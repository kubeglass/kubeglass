// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import (
	"sync"
	"testing"
	"time"
)

// TTLCache - construction

func TestNewTTLCache(t *testing.T) {
	t.Parallel()

	c := NewTTLCache[string](time.Minute, 100)
	if c.Size() != 0 {
		t.Errorf("new cache Size() = %d, want 0", c.Size())
	}
}

func TestTTLCache_SetGet(t *testing.T) {
	t.Parallel()

	c := NewTTLCache[string](time.Minute, 100)
	c.Set("key1", "value1")

	got, ok := c.Get("key1")
	if !ok {
		t.Fatal("Get should find key1")
	}
	if got != "value1" {
		t.Errorf("Get = %q, want %q", got, "value1")
	}
}

func TestTTLCache_GetMissing(t *testing.T) {
	t.Parallel()

	c := NewTTLCache[int](time.Minute, 100)
	_, ok := c.Get("nonexistent")
	if ok {
		t.Error("Get should return false for missing key")
	}
}

func TestTTLCache_GetExpired(t *testing.T) {
	t.Parallel()

	// Use a very short TTL so entries expire immediately.
	c := NewTTLCache[string](time.Nanosecond, 100)
	c.Set("key", "value")

	// Wait for expiration (sleep a bit to ensure passage).
	time.Sleep(time.Millisecond)

	_, ok := c.Get("key")
	if ok {
		t.Error("Get should return false for expired entry")
	}
}

func TestTTLCache_Overwrite(t *testing.T) {
	t.Parallel()

	c := NewTTLCache[string](time.Minute, 100)
	c.Set("key", "v1")
	c.Set("key", "v2")

	got, ok := c.Get("key")
	if !ok {
		t.Fatal("Get should find key")
	}
	if got != "v2" {
		t.Errorf("Get = %q, want %q", got, "v2")
	}
	if c.Size() != 1 {
		t.Errorf("Size = %d, want 1 (overwrite should not add entry)", c.Size())
	}
}

// Eviction at capacity

func TestTTLCache_EvictsOldestAtCapacity(t *testing.T) {
	t.Parallel()

	c := NewTTLCache[int](time.Hour, 3)
	c.Set("a", 1)
	time.Sleep(time.Millisecond)
	c.Set("b", 2)
	time.Sleep(time.Millisecond)
	c.Set("c", 3)

	// At capacity. Adding a 4th should evict "a" (oldest).
	c.Set("d", 4)

	if c.Size() != 3 {
		t.Errorf("Size = %d, want 3", c.Size())
	}
	if _, ok := c.Get("a"); ok {
		t.Error("'a' should have been evicted as the oldest")
	}
	if _, ok := c.Get("d"); !ok {
		t.Error("'d' should be present")
	}
}

func TestTTLCache_CapacityOne(t *testing.T) {
	t.Parallel()

	c := NewTTLCache[string](time.Hour, 1)
	c.Set("first", "1")
	c.Set("second", "2")

	if c.Size() != 1 {
		t.Errorf("Size = %d, want 1", c.Size())
	}
	if _, ok := c.Get("first"); ok {
		t.Error("'first' should be evicted")
	}
	if got, ok := c.Get("second"); !ok || got != "2" {
		t.Error("'second' should be present with value '2'")
	}
}

// Delete

func TestTTLCache_Delete(t *testing.T) {
	t.Parallel()

	c := NewTTLCache[string](time.Minute, 100)
	c.Set("key", "value")
	c.Delete("key")

	_, ok := c.Get("key")
	if ok {
		t.Error("Get should return false after Delete")
	}
	if c.Size() != 0 {
		t.Errorf("Size = %d, want 0 after Delete", c.Size())
	}
}

func TestTTLCache_DeleteNonexistent(t *testing.T) {
	t.Parallel()

	c := NewTTLCache[string](time.Minute, 100)
	c.Delete("nonexistent") // should not panic
}

// Clear

func TestTTLCache_Clear(t *testing.T) {
	t.Parallel()

	c := NewTTLCache[int](time.Minute, 100)
	for i := range 10 {
		c.Set(string(rune('a'+i)), i)
	}
	if c.Size() != 10 {
		t.Fatalf("pre-Clear Size = %d, want 10", c.Size())
	}

	c.Clear()
	if c.Size() != 0 {
		t.Errorf("post-Clear Size = %d, want 0", c.Size())
	}
}

// Cleanup - expired entry removal

func TestTTLCache_Cleanup(t *testing.T) {
	t.Parallel()

	c := NewTTLCache[string](time.Nanosecond, 100)
	c.Set("expired1", "v1")
	c.Set("expired2", "v2")

	time.Sleep(time.Millisecond)

	// Add a fresh entry with a long TTL by setting the cache TTL first,
	// then adding. Actually, the TTL is per-cache, so we just verify
	// expired entries are cleaned up.
	c.Cleanup()

	if c.Size() != 0 {
		t.Errorf("after Cleanup, Size = %d, want 0", c.Size())
	}
}

// Concurrent safety

func TestTTLCache_ConcurrentAccess(t *testing.T) {
	t.Parallel()

	c := NewTTLCache[int](time.Minute, 1000)

	var wg sync.WaitGroup
	// Writers
	for i := range 100 {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			key := string(rune('A' + (i % 26)))
			c.Set(key, i)
		}(i)
	}

	// Readers
	for range 100 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c.Get("A")
			c.Size()
		}()
	}

	// Deleters
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c.Delete("B")
		}()
	}

	// Cleanups
	for range 10 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c.Cleanup()
		}()
	}

	wg.Wait()
	// If we reach here without a race detector failure, the test passes.
}

func TestTTLCache_StructValue(t *testing.T) {
	t.Parallel()

	type item struct {
		Name  string
		Count int
	}

	c := NewTTLCache[item](time.Minute, 10)
	c.Set("pod", item{Name: "nginx", Count: 3})

	got, ok := c.Get("pod")
	if !ok {
		t.Fatal("should find 'pod'")
	}
	if got.Name != "nginx" || got.Count != 3 {
		t.Errorf("got %+v, want {Name:nginx Count:3}", got)
	}
}
