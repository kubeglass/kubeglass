// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"testing"
	"time"
)

// util.TTLCache drops expired entries only when it is full: the shared
// lists, whole namespaces' lists, stayed in memory until 5,000 of them had
// been kept. Both caches drop expired entries as they keep new ones.
func TestSharedLists_DropExpiredListsAsTheyKeepNew(t *testing.T) {
	t.Parallel()
	c := newSearchCache[sharedList](20*time.Millisecond, maxSharedLists)
	c.Set("old", sharedList{list: &apiList{}})
	time.Sleep(30 * time.Millisecond)
	c.Set("new", sharedList{list: &apiList{}})
	if got := c.Size(); got != 1 {
		t.Fatalf("kept %d lists after the first expired, want 1", got)
	}
	// The package's own caches are of that kind.
	_ = []*searchCache[sharedList]{sharedLists}
	_ = []*searchCache[uint64]{listEpochs}
}

// An identity's epoch went back to 0 after listShareTTL, while a list read
// as its change began could still be kept under 0 (it is kept when its read
// ends, up to sharedListTimeout later, for listShareTTL): that list, from
// before the change, answered again.
func TestListEpochs_OutliveEveryListKeptUnderTheEpochBefore(t *testing.T) {
	t.Parallel()
	if longest := sharedListTimeout + listShareTTL; listEpochs.ttl <= longest {
		t.Fatalf("an epoch is kept %v, no longer than a list under the one before it (%v)", listEpochs.ttl, longest)
	}
}
