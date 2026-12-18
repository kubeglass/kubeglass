// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/runtime"
	k8stesting "k8s.io/client-go/testing"
)

// A search waits for a kind the cache is still loading at most
// searchSyncWait, the summaries' own lists too: a short Deployment's pods,
// read for its summary, waited the cache's full 20 s while the pod list
// was slow.
func TestSearch_ASummaryWaitsNoLongerThanTheSearch(t *testing.T) {
	h, router := testAPIRouter(t, append(shortDeployment(), unreadyPod("web-j", "rs-web", time.Minute))...)
	fakeClientset(t, h).PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		time.Sleep(3 * time.Second)
		return false, nil, nil
	})
	start := time.Now()
	rec := apiPost(t, router, "/api/v1/search", `{"query":"web"}`)
	took := time.Since(start)
	if rec.Code != http.StatusOK {
		t.Fatalf("search: %d %s", rec.Code, rec.Body)
	}
	if took > 2*time.Second {
		t.Errorf("the search took %s, want about the %s it waits for a kind", took.Round(time.Millisecond), searchSyncWait)
	}
}
