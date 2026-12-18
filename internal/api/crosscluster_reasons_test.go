// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

func refusing(err error) k8stesting.ReactionFunc {
	return func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, err }
}

// Compare says why a cluster gave nothing: you may not list the kind
// there, the cluster doesn't have it, or it didn't answer.
func TestCrossClusterCompare_SaysWhyAClusterGaveNothing(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	driftCluster(t, h, "ok", appConfig("on"))
	driftCluster(t, h, "forbidden").PrependReactor("list", "configmaps", refusing(apierrors.NewForbidden(schema.GroupResource{Resource: "configmaps"}, "", nil)))
	driftCluster(t, h, "nocrd").PrependReactor("list", "configmaps", refusing(apierrors.NewNotFound(schema.GroupResource{Resource: "configmaps"}, "")))
	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()
	cs, dyn := realClients(t, closed.URL)
	k8s.RegisterTestClusterClient(h.kubeManager, "dead", cs, dyn)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)

	rec := apiPost(t, mux, "/api/v1/cross-cluster/compare", `{"contexts":["ok","forbidden","nocrd","dead"],"group":"","version":"v1","resource":"configmaps","namespace":"shop"}`)
	requireStatus(t, rec, http.StatusOK)
	var res CrossClusterCompareResponse
	decodeAPIResponse(t, rec, &res)
	for cluster, reason := range map[string]string{"ok": "", "forbidden": driftForbidden, "nocrd": driftNotInstalled, "dead": driftNoAnswer} {
		if got := res.Results[cluster]; got == nil || got.Reason != reason {
			t.Errorf("%s: %+v, want reason %q", cluster, got, reason)
		}
	}
}

// An object one cluster lacks is an answer, named, not a gateway error the
// page would call an unreachable cluster and ask again; a refusal is one.
func TestCrossClusterDiff_AnObjectOneClusterLacks(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	driftCluster(t, h, "staging", appConfig("on"))
	driftCluster(t, h, "prod")
	driftCluster(t, h, "locked").PrependReactor("get", "configmaps", refusing(apierrors.NewForbidden(schema.GroupResource{Resource: "configmaps"}, "app-config", nil)))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	diff := func(source, target string) (int, string, string) {
		rec := apiPost(t, mux, "/api/v1/cross-cluster/diff", `{"sourceContext":"`+source+`","targetContext":"`+target+`","group":"","version":"v1","resource":"configmaps","namespace":"shop","name":"app-config"}`)
		var body struct{ Error, Message string }
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		return rec.Code, body.Error, body.Message
	}
	if code, e, msg := diff("staging", "prod"); code != http.StatusNotFound || e != "not_found_in_target" || !strings.Contains(msg, `"prod"`) {
		t.Errorf("missing in target: %d %s %q", code, e, msg)
	}
	if code, e, msg := diff("prod", "staging"); code != http.StatusNotFound || e != "not_found_in_source" || !strings.Contains(msg, `"prod"`) {
		t.Errorf("missing in source: %d %s %q", code, e, msg)
	}
	if code, e, _ := diff("prod", "prod"); code != http.StatusNotFound || e != ErrCodeNotFound {
		t.Errorf("missing in both: %d %s", code, e)
	}
	if code, _, msg := diff("staging", "locked"); code != http.StatusForbidden || !strings.Contains(msg, `"locked"`) {
		t.Errorf("refused in target: %d %q", code, msg)
	}
	// Missing in one and unread in the other: only the first is known.
	if code, e, msg := diff("prod", "locked"); code != http.StatusForbidden || e != "source_missing_target_unread" || !strings.Contains(msg, `"locked"`) {
		t.Errorf("missing in source, refused in target: %d %s %q", code, e, msg)
	}
	if code, e, _ := diff("locked", "prod"); code != http.StatusForbidden || e != "target_missing_source_unread" {
		t.Errorf("refused in source, missing in target: %d %s", code, e)
	}
	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()
	cs, dyn := realClients(t, closed.URL)
	k8s.RegisterTestClusterClient(h.kubeManager, "dead", cs, dyn)
	if code, e, _ := diff("prod", "dead"); code != http.StatusBadGateway || e != "source_missing_target_unread" {
		t.Errorf("missing in source, no answer from target: %d %s", code, e)
	}
}
