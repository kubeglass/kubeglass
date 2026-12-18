// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"
)

// TestNewMetricsCache verifies that a newly created cache has zero entries and
// the expected default TTL behavior.
func TestNewMetricsCache(t *testing.T) {
	t.Parallel()

	t.Run("default unlimited entries", func(t *testing.T) {
		t.Parallel()
		c := NewCache(context.Background(), time.Second)
		defer c.Close()

		stats := c.Stats()
		if stats.Size != 0 {
			t.Errorf("new cache Size = %d, want 0", stats.Size)
		}
		if stats.Hits != 0 || stats.Misses != 0 || stats.Evictions != 0 {
			t.Errorf("new cache stats = %+v, want all zeros", stats)
		}
	})

	t.Run("with max entries", func(t *testing.T) {
		t.Parallel()
		c := NewCache(context.Background(), time.Second, 100)
		defer c.Close()

		stats := c.Stats()
		if stats.Size != 0 {
			t.Errorf("new cache Size = %d, want 0", stats.Size)
		}
	})
}

// TestGetSet verifies basic Get and Set operations: setting a value and
// retrieving it, checking cache hits and misses.
func TestGetSet(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name     string
		key      string
		value    any
		wantHit  bool
		queryKey string
	}{
		{
			name:    "string value",
			key:     "cpu_usage",
			value:   "42.5%",
			wantHit: true,
		},
		{
			name:    "int value",
			key:     "node_count",
			value:   5,
			wantHit: true,
		},
		{
			name:    "struct value",
			key:     "complex",
			value:   struct{ X, Y int }{10, 20},
			wantHit: true,
		},
		{
			name:    "nil value",
			key:     "nil_entry",
			value:   nil,
			wantHit: true,
		},
		{
			name:     "miss on non-existent key",
			key:      "exists",
			value:    "data",
			queryKey: "does_not_exist",
			wantHit:  false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			c := NewCache(context.Background(), 5*time.Second)
			defer c.Close()

			c.Set(tt.key, tt.value)

			queryKey := tt.key
			if tt.queryKey != "" {
				queryKey = tt.queryKey
			}

			got, ok := c.Get(queryKey)
			if ok != tt.wantHit {
				t.Fatalf("Get(%q) ok = %v, want %v", queryKey, ok, tt.wantHit)
			}
			if tt.wantHit && got != tt.value {
				t.Errorf("Get(%q) = %v, want %v", queryKey, got, tt.value)
			}
		})
	}
}

// TestGetSet_StatsCounters verifies that hits and misses counters are
// incremented correctly.
func TestGetSet_StatsCounters(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), 5*time.Second)
	defer c.Close()

	c.Set("key1", "val1")

	// 2 hits
	c.Get("key1")
	c.Get("key1")
	// 3 misses
	c.Get("nope1")
	c.Get("nope2")
	c.Get("nope3")

	stats := c.Stats()
	if stats.Hits != 2 {
		t.Errorf("Hits = %d, want 2", stats.Hits)
	}
	if stats.Misses != 3 {
		t.Errorf("Misses = %d, want 3", stats.Misses)
	}
}

// TestSetOverwrite verifies that setting the same key twice overwrites the
// previous value.
func TestSetOverwrite(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), 5*time.Second)
	defer c.Close()

	c.Set("key", "value1")
	c.Set("key", "value2")

	got, ok := c.Get("key")
	if !ok {
		t.Fatal("expected hit on overwritten key")
	}
	if got != "value2" {
		t.Errorf("Get(key) = %v, want value2", got)
	}

	stats := c.Stats()
	if stats.Size != 1 {
		t.Errorf("Size = %d after overwrite, want 1", stats.Size)
	}
}

// TestTTLExpiration verifies that entries expire after their TTL and
// subsequent Gets return a miss.
func TestTTLExpiration(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), 50*time.Millisecond)
	defer c.Close()

	c.Set("ephemeral", "data")

	// Immediately should be a hit.
	if _, ok := c.Get("ephemeral"); !ok {
		t.Fatal("expected hit immediately after Set")
	}

	// Poll until the TTL expires and the entry is missed.
	deadline := time.After(2 * time.Second)
	for {
		if _, ok := c.Get("ephemeral"); !ok {
			break
		}
		select {
		case <-deadline:
			t.Fatal("expected miss after TTL expiration")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// TestSetWithTTL verifies that SetWithTTL applies a custom TTL that differs
// from the cache's default TTL.
func TestSetWithTTL(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), 10*time.Second)
	defer c.Close()

	c.SetWithTTL("short-lived", "data", 50*time.Millisecond)

	if _, ok := c.Get("short-lived"); !ok {
		t.Fatal("expected hit immediately after SetWithTTL")
	}

	// Poll until the custom TTL expires.
	deadline := time.After(2 * time.Second)
	for {
		if _, ok := c.Get("short-lived"); !ok {
			break
		}
		select {
		case <-deadline:
			t.Fatal("expected miss after custom TTL expiration")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// TestSetWithTTL_NonPositiveFallsBackToDefault verifies that a non-positive
// TTL falls back to the cache's default TTL.
func TestSetWithTTL_NonPositiveFallsBackToDefault(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), 5*time.Second)
	defer c.Close()

	c.SetWithTTL("key", "val", 0)

	if _, ok := c.Get("key"); !ok {
		t.Fatal("expected hit - non-positive TTL should use default (5s)")
	}
}

// TestDelete verifies that Delete removes entries from the cache.
func TestDelete(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), 5*time.Second)
	defer c.Close()

	c.Set("to-delete", "value")
	c.Delete("to-delete")

	if _, ok := c.Get("to-delete"); ok {
		t.Fatal("expected miss after Delete")
	}

	stats := c.Stats()
	if stats.Size != 0 {
		t.Errorf("Size = %d after Delete, want 0", stats.Size)
	}
}

// TestDelete_NonExistentKey verifies that deleting a non-existent key is a
// no-op and does not panic.
func TestDelete_NonExistentKey(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), 5*time.Second)
	defer c.Close()

	c.Delete("does-not-exist")

	stats := c.Stats()
	if stats.Size != 0 {
		t.Errorf("Size = %d, want 0", stats.Size)
	}
}

// TestClear verifies that Clear removes all entries from the cache but
// preserves the statistics counters (as they should be monotonically increasing).
func TestClear(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), 5*time.Second)
	defer c.Close()

	c.Set("a", 1)
	c.Set("b", 2)
	c.Set("c", 3)
	c.Get("a") // 1 hit
	c.Get("x") // 1 miss

	c.Clear()

	stats := c.Stats()
	if stats.Size != 0 {
		t.Errorf("Size = %d after Clear, want 0", stats.Size)
	}
	if stats.Hits != 1 {
		t.Errorf("Hits = %d after Clear, want 1 (preserved)", stats.Hits)
	}
	if stats.Misses != 1 {
		t.Errorf("Misses = %d after Clear, want 1 (preserved)", stats.Misses)
	}

	for _, key := range []string{"a", "b", "c"} {
		if _, ok := c.Get(key); ok {
			t.Errorf("expected miss for key %q after Clear", key)
		}
	}
}

// TestMaxEntries_Eviction verifies that when the cache reaches its max entry
// limit, the oldest entry (by insertion order) is evicted.
func TestMaxEntries_Eviction(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), 5*time.Second, 3)
	defer c.Close()

	c.Set("first", 1)
	c.Set("second", 2)
	c.Set("third", 3)

	// Cache is full (3/3). Setting a 4th entry should evict "first".
	c.Set("fourth", 4)

	if _, ok := c.Get("first"); ok {
		t.Error("expected 'first' to be evicted after exceeding maxEntries")
	}

	for _, key := range []string{"second", "third", "fourth"} {
		if _, ok := c.Get(key); !ok {
			t.Errorf("expected %q to still be in cache", key)
		}
	}

	stats := c.Stats()
	if stats.Size != 3 {
		t.Errorf("Size = %d, want 3", stats.Size)
	}
	if stats.Evictions < 1 {
		t.Errorf("Evictions = %d, want >= 1", stats.Evictions)
	}
}

// TestMaxEntries_OverwriteDoesNotEvict verifies that overwriting an existing
// key does not count as a new insertion and does not evict other entries.
func TestMaxEntries_OverwriteDoesNotEvict(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), 5*time.Second, 2)
	defer c.Close()

	c.Set("a", 1)
	c.Set("b", 2)

	// Overwrite "a" - should NOT evict "b".
	c.Set("a", 10)

	if _, ok := c.Get("b"); !ok {
		t.Error("expected 'b' to still be present after overwriting 'a'")
	}
	got, ok := c.Get("a")
	if !ok {
		t.Fatal("expected 'a' to be present after overwrite")
	}
	if got != 10 {
		t.Errorf("Get(a) = %v, want 10", got)
	}
}

// TestConcurrentAccess exercises the cache with concurrent readers and writers
// to verify thread safety under contention.
func TestConcurrentAccess(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), time.Second, 100)
	defer c.Close()

	const goroutines = 50
	const opsPerGoroutine = 100

	var wg sync.WaitGroup
	wg.Add(goroutines)

	for i := range goroutines {
		go func(id int) {
			defer wg.Done()
			for j := range opsPerGoroutine {
				key := fmt.Sprintf("key-%d-%d", id, j)
				c.Set(key, j)
				c.Get(key)
				if j%10 == 0 {
					c.Delete(key)
				}
			}
		}(i)
	}

	wg.Wait()

	stats := c.Stats()
	if stats.Hits+stats.Misses == 0 {
		t.Error("expected non-zero hit+miss count after concurrent operations")
	}
}

// TestWarmCache verifies that WarmCache pre-populates the cache with the
// provided keys and that all entries are accessible afterward.
func TestWarmCache(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), 5*time.Second)
	defer c.Close()

	keys := []string{"cpu", "mem", "disk"}
	warmFn := func(_ context.Context, key string) (any, error) {
		return "value-for-" + key, nil
	}

	err := c.WarmCache(context.Background(), keys, warmFn)
	if err != nil {
		t.Fatalf("WarmCache() error: %v", err)
	}

	for _, key := range keys {
		got, ok := c.Get(key)
		if !ok {
			t.Errorf("expected hit for warmed key %q", key)
			continue
		}
		want := "value-for-" + key
		if got != want {
			t.Errorf("Get(%q) = %v, want %v", key, got, want)
		}
	}
}

// TestWarmCache_WithErrors verifies that WarmCache collects and returns
// errors from failing warm functions, while still caching successful results.
func TestWarmCache_WithErrors(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), 5*time.Second)
	defer c.Close()

	keys := []string{"ok-key", "fail-key", "ok-key-2"}
	warmFn := func(_ context.Context, key string) (any, error) {
		if key == "fail-key" {
			return nil, fmt.Errorf("simulated failure")
		}
		return "result-" + key, nil
	}

	err := c.WarmCache(context.Background(), keys, warmFn)
	if err == nil {
		t.Fatal("WarmCache() should return an error when a warm function fails")
	}

	if _, ok := c.Get("ok-key"); !ok {
		t.Error("expected 'ok-key' to be cached despite other failures")
	}
	if _, ok := c.Get("ok-key-2"); !ok {
		t.Error("expected 'ok-key-2' to be cached despite other failures")
	}
	if _, ok := c.Get("fail-key"); ok {
		t.Error("expected 'fail-key' to NOT be cached after warm failure")
	}
}

// TestWarmCache_ContextCancellation verifies that WarmCache respects context
// cancellation and stops dispatching new warm-up tasks.
func TestWarmCache_ContextCancellation(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), 5*time.Second)
	defer c.Close()

	ctx, cancel := context.WithCancel(context.Background())
	cancel() // Cancel immediately.

	keys := []string{"a", "b", "c", "d", "e"}
	warmFn := func(_ context.Context, _ string) (any, error) {
		return "val", nil
	}

	// The main assertion is that WarmCache returns without hanging.
	_ = c.WarmCache(ctx, keys, warmFn)
}

// TestClose_Idempotent verifies that Close() can be called multiple times
// without panicking.
func TestClose_Idempotent(t *testing.T) {
	t.Parallel()

	c := NewCache(context.Background(), time.Second)

	c.Close()
	c.Close()
	c.Close()
}

// TestCacheEntry_IsExpired verifies the cacheEntry.isExpired helper.
func TestCacheEntry_IsExpired(t *testing.T) {
	t.Parallel()

	t.Run("not expired", func(t *testing.T) {
		t.Parallel()
		e := &cacheEntry{
			value:     "test",
			expiresAt: time.Now().Add(time.Hour),
		}
		if e.isExpired() {
			t.Error("entry with future expiresAt should not be expired")
		}
	})

	t.Run("expired", func(t *testing.T) {
		t.Parallel()
		e := &cacheEntry{
			value:     "test",
			expiresAt: time.Now().Add(-time.Second),
		}
		if !e.isExpired() {
			t.Error("entry with past expiresAt should be expired")
		}
	})
}
