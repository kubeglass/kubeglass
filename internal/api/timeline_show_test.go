// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// Show picks entries before the cut at the limit, so older warnings
// aren't lost behind newer normal events, and total counts what was
// picked.
func TestTimelineShowPicksBeforeTheCut(t *testing.T) {
	t.Parallel()
	now := time.Now()
	var objs []runtime.Object
	for i := range 1100 {
		ev := tlEvent("shop", fmt.Sprintf("normal-%04d.a", i), fmt.Sprintf("p-%04d", i), fmt.Sprintf("Started%d", i), now.Add(-20*time.Minute+time.Duration(i)*time.Second/2))
		ev.Type = "Normal"
		objs = append(objs, ev)
	}
	for i := range 5 {
		objs = append(objs, tlEvent("shop", fmt.Sprintf("warn-%d.a", i), fmt.Sprintf("w-%d", i), fmt.Sprintf("BackOff%d", i), now.Add(-40*time.Minute+time.Duration(i)*time.Minute)))
	}
	cs := fake.NewClientset(objs...)
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.DisableListCacheForTest(km)
	h := NewTimelineHandler(km, nil)
	clients := &k8s.Clients{Context: "show", User: "local-user", Clientset: cs}

	all := getTimeline(t, h, clients, "?namespace=shop&window=1h&limit=1000")
	if len(all.Entries) != 1000 || all.Total != 1105 {
		t.Fatalf("all: %d entries of %d, want 1000 of 1105", len(all.Entries), all.Total)
	}
	warnings := getTimeline(t, h, clients, "?namespace=shop&window=1h&limit=1000&show=warnings")
	if len(warnings.Entries) != 5 || warnings.Total != 5 {
		t.Errorf("warnings: %d entries of %d, want the 5 warnings", len(warnings.Entries), warnings.Total)
	}
	events := getTimeline(t, h, clients, "?namespace=shop&window=1h&limit=1000&show=changes")
	if len(events.Entries) != 0 || events.Total != 0 {
		t.Errorf("changes: %d entries of %d, want none", len(events.Entries), events.Total)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/v1/timeline?show=nonsense", nil)
	req = req.WithContext(k8s.WithClients(req.Context(), clients))
	rec := httptest.NewRecorder()
	h.handleTimeline(rec, req)
	requireStatus(t, rec, http.StatusBadRequest)
}
