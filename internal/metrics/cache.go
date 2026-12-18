// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Cache is an in-memory cache that sits between the
// PrometheusClient and the HTTP/WebSocket handlers, reducing redundant
// PromQL queries for frequently requested metrics.
package metrics

import (
	"container/list"
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/util"
)

// Safety limits - prevent oversized entries from consuming excessive memory.

const (
	// maxCacheKeyLength is the maximum allowed length for a cache key.
	// Keys exceeding this limit are rejected by Set/SetWithTTL with
	// [ErrCacheKeyTooLong] to prevent memory abuse from pathologically long
	// PromQL query strings or other oversized identifiers.
	maxCacheKeyLength = 4096
)

// ErrCacheKeyTooLong is returned by [Cache.Set] and
// [Cache.SetWithTTL] when the provided key exceeds
// [maxCacheKeyLength] (4096 bytes).
var ErrCacheKeyTooLong = errors.New("cache key exceeds maximum length")

// Cache entry: wraps a cached value with its expiration timestamp.

// cacheEntry holds a single cached item alongside the wall-clock time at
// which it should be considered stale.  The value is stored as any
// so the cache can hold any metric result type (PrometheusResult, alert
// lists, etc.).
type cacheEntry struct {
	// value is the cached metric result.  Callers must type-assert back to
	// the concrete type they expect.
	value any

	// expiresAt is the absolute time after which this entry is stale.
	expiresAt time.Time
}

// isExpired returns true when the entry's TTL has elapsed.
func (e *cacheEntry) isExpired() bool {
	return time.Now().After(e.expiresAt)
}

// CacheStats: snapshot counters returned by Cache.Stats().

// CacheStats is a point-in-time snapshot of cache performance counters.
// It is safe to read concurrently; the struct is returned by value.
type CacheStats struct {
	// Hits is the total number of Get calls that found a non-expired entry.
	Hits int64

	// Misses is the total number of Get calls that returned no value (miss
	// or expired entry).
	Misses int64

	// Evictions is the total number of entries removed during eviction sweeps.
	Evictions int64

	// Size is the current number of entries in the cache (including any that
	// may be expired but not yet evicted).
	Size int
}

// Cache: thread-safe, TTL-based cache for metric query results.

// Cache is a concurrency-safe, in-memory cache with a configurable
// default TTL and an optional maximum entry count.  It is designed to sit
// between the PrometheusClient and the HTTP/WebSocket handlers so that
// frequently requested metrics (e.g. cluster-wide CPU) are not re-queried
// on every request.
//
// Tradeoffs made here:
//   - Expired entries are swept in the background every defaultTTL, not the
//     moment they expire, so Size can include a few stale ones.
//   - With maxEntries set, a full cache drops its oldest entry (by insertion
//     order, not by last use) when a new one would exceed the limit.
type Cache struct {
	// mu guards the items map and insertOrder list.
	mu sync.RWMutex

	// items maps cache keys (typically the PromQL query string or a derived
	// identifier) to their cached entries.
	items map[string]*cacheEntry

	// insertOrder tracks keys in insertion order for LRU-style eviction
	// using a doubly-linked list for O(1) removal.
	insertOrder *list.List

	// insertIndex maps cache keys to their list.Element for O(1) lookup
	// within the insertOrder list.
	insertIndex map[string]*list.Element

	// defaultTTL is applied when Set is called without an explicit TTL.
	defaultTTL time.Duration

	// maxEntries is the maximum number of entries allowed in the cache.
	// 0 means unlimited.
	maxEntries int

	// hits / misses / evictions are running counters updated atomically
	// without requiring a write lock.
	hits      atomic.Int64
	misses    atomic.Int64
	evictions atomic.Int64

	// stopEviction is closed to signal the background eviction goroutine
	// to stop.  It is set by Close().
	stopEviction chan struct{}

	// closeOnce makes Close() idempotent.
	closeOnce sync.Once

	// MaxWarmConcurrency overrides [DefaultWarmConcurrency] for [WarmCache]
	// when the per-call concurrency parameter is not provided. A value ≤ 0
	// means use [DefaultWarmConcurrency].
	MaxWarmConcurrency int
}

// NewCache initializes a cache with the given default TTL and maximum
// entry count, and starts a background eviction goroutine that sweeps expired
// entries every `defaultTTL` interval.  Pass maxEntries <= 0 for unlimited.
//
// The provided context is monitored alongside the internal stop channel so
// that the eviction goroutine exits when either the context is canceled or
// Close() is called.
//
//	cache := NewCache(ctx, 5 * time.Second, 1000)
//	defer cache.Close()
func NewCache(ctx context.Context, defaultTTL time.Duration, maxEntries ...int) *Cache {
	max := 0
	if len(maxEntries) > 0 && maxEntries[0] > 0 {
		max = maxEntries[0]
	}

	c := &Cache{
		items:        make(map[string]*cacheEntry),
		insertOrder:  list.New(),
		insertIndex:  make(map[string]*list.Element),
		defaultTTL:   defaultTTL,
		maxEntries:   max,
		stopEviction: make(chan struct{}),
	}

	// Start the background eviction loop.  The goroutine will exit when
	// Close() is called or the context is canceled.
	util.SafeGoNamed("cache-eviction-loop", func() { c.evictionLoop(ctx) })

	return c
}

// Get retrieves a cached value by key.  It returns (value, true) on a cache
// hit and (nil, false) on a miss or expired entry.  Expired entries are lazily
// removed on access so that subsequent Gets do not encounter them.
func (c *Cache) Get(key string) (any, bool) {
	c.mu.RLock()
	entry, found := c.items[key]
	c.mu.RUnlock()

	// Key not present at all - fast miss.
	if !found {
		c.misses.Add(1)
		return nil, false
	}

	// Key present but expired - lazy eviction.
	if entry.isExpired() {
		c.mu.Lock()
		// Double-check under write lock (another goroutine may have already
		// evicted or refreshed the entry).
		if e, ok := c.items[key]; ok && e.isExpired() {
			delete(c.items, key)
			if elem, ok := c.insertIndex[key]; ok {
				c.insertOrder.Remove(elem)
				delete(c.insertIndex, key)
			}
			c.evictions.Add(1)
		}
		c.mu.Unlock()
		c.misses.Add(1)
		return nil, false
	}

	// Valid hit.
	c.hits.Add(1)
	return entry.value, true
}

// Set stores a value in the cache under the given key using the cache's
// default TTL. Returns [ErrCacheKeyTooLong] if the key exceeds
// [maxCacheKeyLength].
func (c *Cache) Set(key string, value any) error {
	return c.SetWithTTL(key, value, c.defaultTTL)
}

// SetWithTTL stores a value with an explicit TTL.  If ttl <= 0 the default
// TTL is used.  When maxEntries is configured and the cache is full, the
// oldest entry (by insertion order) is evicted to make room.
//
// Returns [ErrCacheKeyTooLong] if the key exceeds [maxCacheKeyLength].
func (c *Cache) SetWithTTL(key string, value any, ttl time.Duration) error {
	// Reject oversized keys to prevent memory abuse.
	if len(key) > maxCacheKeyLength {
		log.Warn().Int("key_len", len(key)).Int("max", maxCacheKeyLength).Msg("Cache key exceeds maximum length; entry discarded")
		return fmt.Errorf("%w: length %d exceeds limit %d", ErrCacheKeyTooLong, len(key), maxCacheKeyLength)
	}

	if ttl <= 0 {
		ttl = c.defaultTTL
	}

	c.mu.Lock()
	// If the key already exists, remove it from insertOrder so it can be
	// re-added at the end (refresh its position).
	if _, exists := c.items[key]; exists {
		if elem, ok := c.insertIndex[key]; ok {
			c.insertOrder.Remove(elem)
			delete(c.insertIndex, key)
		}
	} else if c.maxEntries > 0 && len(c.items) >= c.maxEntries {
		// Cache is full - evict the oldest entry.
		if front := c.insertOrder.Front(); front != nil {
			oldestKey := front.Value.(string)
			c.insertOrder.Remove(front)
			delete(c.insertIndex, oldestKey)
			delete(c.items, oldestKey)
			c.evictions.Add(1)
		}
	}

	c.items[key] = &cacheEntry{
		value:     value,
		expiresAt: time.Now().Add(ttl),
	}
	elem := c.insertOrder.PushBack(key)
	c.insertIndex[key] = elem
	c.mu.Unlock()

	return nil
}

// Delete removes a single key from the cache.  It is a no-op if the key does
// not exist.
func (c *Cache) Delete(key string) {
	c.mu.Lock()
	if _, exists := c.items[key]; exists {
		delete(c.items, key)
		if elem, ok := c.insertIndex[key]; ok {
			c.insertOrder.Remove(elem)
			delete(c.insertIndex, key)
		}
	}
	c.mu.Unlock()
}

// Clear removes all entries from the cache.
// Note: statistics counters (hits, misses, evictions) are intentionally NOT
// reset because Prometheus counters must be monotonically increasing.
func (c *Cache) Clear() {
	c.mu.Lock()
	c.items = make(map[string]*cacheEntry)
	c.insertOrder = list.New()
	c.insertIndex = make(map[string]*list.Element)
	c.mu.Unlock()
}

// Stats returns a snapshot of the current cache statistics.
func (c *Cache) Stats() CacheStats {
	c.mu.RLock()
	size := len(c.items)
	c.mu.RUnlock()

	return CacheStats{
		Hits:      c.hits.Load(),
		Misses:    c.misses.Load(),
		Evictions: c.evictions.Load(),
		Size:      size,
	}
}

// Close shuts down the background eviction goroutine.  It should be called
// when the cache is no longer needed (e.g. on server shutdown). Safe to call
// multiple times.
func (c *Cache) Close() {
	c.closeOnce.Do(func() {
		close(c.stopEviction)
	})
}

// DefaultWarmConcurrency is the default number of concurrent goroutines used
// by WarmCache when no explicit concurrency is specified. This can be
// overridden per-cache via the MaxWarmConcurrency field, or per-call via the
// concurrency parameter of [WarmCache].
const DefaultWarmConcurrency = 10

// WarmFunc is a function that, given a context and cache key, returns the
// value to be stored (or an error).  It is used by WarmCache to pre-populate
// entries.  The context should be checked for cancellation in long-running
// warm-up operations.
type WarmFunc func(ctx context.Context, key string) (any, error)

// WarmCache pre-populates the cache with the provided keys by calling the
// warming function for each one. Errors are collected and returned as a
// combined error, and a summary of successes and failures is logged so that
// callers have visibility into partial warm-up outcomes.
//
// The provided context is passed to each WarmFunc invocation and is also
// checked between dispatches so that cancellation stops further work.
func (c *Cache) WarmCache(ctx context.Context, keys []string, fn WarmFunc, concurrency ...int) error {
	var (
		mu       sync.Mutex
		errs     []error
		wg       sync.WaitGroup
		errCount int64
	)

	// Determine concurrency bound: explicit parameter > struct field > default.
	maxConcurrency := DefaultWarmConcurrency
	if c.MaxWarmConcurrency > 0 {
		maxConcurrency = c.MaxWarmConcurrency
	}
	if len(concurrency) > 0 && concurrency[0] > 0 {
		maxConcurrency = concurrency[0]
	}
	sem := make(chan struct{}, maxConcurrency)

	for _, key := range keys {
		// Check for cancellation before dispatching each warm-up task.
		if err := ctx.Err(); err != nil {
			break
		}

		wg.Add(1)
		util.SafeGoNamed("cache-warmup", func() {
			defer wg.Done()
			sem <- struct{}{}        // acquire
			defer func() { <-sem }() // release

			val, err := fn(ctx, key)
			if err != nil {
				mu.Lock()
				errs = append(errs, fmt.Errorf("warming key %q: %w", key, err))
				errCount++
				mu.Unlock()
				return
			}

			if err := c.Set(key, val); err != nil {
				mu.Lock()
				errs = append(errs, fmt.Errorf("warming key %q: %w", key, err))
				errCount++
				mu.Unlock()
			}
		})
	}

	wg.Wait()

	// Log a summary so operators can see warm-up health at a glance.
	successes := int64(len(keys)) - errCount
	if errCount > 0 {
		log.Warn().
			Int64("succeeded", successes).
			Int64("failed", errCount).
			Int("total_keys", len(keys)).
			Msg("Cache warm-up completed with errors")
		return fmt.Errorf("cache warming encountered %d error(s) out of %d keys: %w", errCount, len(keys), errors.Join(errs...))
	}

	log.Info().
		Int64("succeeded", successes).
		Int("total_keys", len(keys)).
		Msg("Cache warm-up completed successfully")
	return nil
}

// evictionLoop runs in a background goroutine and periodically sweeps the
// cache to remove expired entries.  This prevents unbounded memory growth
// if keys are set but never subsequently read (which would miss the lazy
// eviction in Get).
//
// The loop exits when either the provided context is canceled or the
// internal stopEviction channel is closed (via Close()).
func (c *Cache) evictionLoop(ctx context.Context) {
	ticker := time.NewTicker(c.defaultTTL)
	defer ticker.Stop()

	for {
		select {
		case <-ticker.C:
			c.evictExpired()
		case <-c.stopEviction:
			return
		case <-ctx.Done():
			return
		}
	}
}

// evictExpired iterates over all cache entries and removes those whose TTL
// has elapsed.  It runs under a write lock, so it should be fast.
func (c *Cache) evictExpired() {
	now := time.Now()

	c.mu.Lock()
	defer c.mu.Unlock()

	// Collect keys to remove.
	for key, entry := range c.items {
		if now.After(entry.expiresAt) {
			delete(c.items, key)
			if elem, ok := c.insertIndex[key]; ok {
				c.insertOrder.Remove(elem)
				delete(c.insertIndex, key)
			}
			c.evictions.Add(1)
		}
	}
}
