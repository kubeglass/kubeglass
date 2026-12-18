// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"testing"
)

// In read-only mode the permission checks the UI makes deny every change,
// so its buttons hide as they do for RBAC, and whoami says why.
func TestReadOnlyMode_CanIAndWhoAmI(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	h.config.ReadOnly = true

	rec := apiPost(t, router, "/api/v1/authz/can-i", `{"checks":[
		{"verb":"list","resource":"pods","namespace":"shop"},
		{"verb":"get","resource":"pods","subresource":"log","namespace":"shop"},
		{"verb":"delete","resource":"pods","namespace":"shop"},
		{"verb":"create","resource":"pods","subresource":"exec","namespace":"shop"},
		{"verb":"patch","resource":"deployments","group":"apps","namespace":"shop"}]}`)
	requireStatus(t, rec, http.StatusOK)
	var resp struct {
		Data authzBatchResponse `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	// Reads keep RBAC's answer; every change is refused for read-only mode.
	for i, res := range resp.Data.Results {
		write := i >= 2
		if write && (res.Allowed || res.Reason != readOnlyReason || !res.ReadOnly) {
			t.Errorf("%s %s/%s = allowed %v reason %q, want refused for read-only mode", res.Verb, res.Resource, res.Subresource, res.Allowed, res.Reason)
		}
		if !write && res.Reason == readOnlyReason {
			t.Errorf("%s %s/%s was refused for read-only mode", res.Verb, res.Resource, res.Subresource)
		}
	}

	rec = apiGet(t, router, "/api/v1/authz/whoami")
	requireStatus(t, rec, http.StatusOK)
	var who struct {
		Data whoamiResponse `json:"data"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &who)
	if !who.Data.ReadOnly || who.Data.PortForward || who.Data.NodeShell {
		t.Errorf("whoami = %+v, want readOnly with port forwarding and node shells off", who.Data)
	}
}
