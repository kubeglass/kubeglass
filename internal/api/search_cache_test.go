// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"testing"
	"time"
)

// What search keeps for the next keystrokes goes once it has expired, as
// later searches come: util.TTLCache drops expired entries only at
// capacity, so keys that can't be hit again (impersonated clients are
// rebuilt every 10 minutes) stayed until it was full.
func TestSearchCacheDropsExpiredEntries(t *testing.T) {
	t.Parallel()
	c := newSearchCache[int](20*time.Millisecond, 100)
	c.Set("a", 1)
	c.Set("b", 2)
	time.Sleep(30 * time.Millisecond)
	c.Set("c", 3)
	if n := c.Size(); n != 1 {
		t.Errorf("%d entries after the first two expired, want 1", n)
	}
	if _, ok := c.Get("c"); !ok {
		t.Error("the entry just set is gone")
	}
}
