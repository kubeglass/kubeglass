// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// A port forward to a cluster whose context was removed from the
// kubeconfig went on with the removed credentials. It ends, and the list
// of ended forwards says why; forwards on other clients, and on clients
// built again for a changed entry, go on.
func TestEndForwardsOf_EndsTheForwardsOfARemovedContext(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	gone := &activePortForward{ID: "gone", PodName: "web-1", stopChan: make(chan struct{}), clients: 7}
	kept := &activePortForward{ID: "kept", PodName: "db-0", stopChan: make(chan struct{}), clients: 8}
	h.portForwardRegistry["gone"], h.portForwardRegistry["kept"] = gone, kept

	h.EndForwardsOf(k8s.RetiredClients{ID: 8, Context: "colima"}) // built again: goes on
	h.EndForwardsOf(k8s.RetiredClients{ID: 7, Context: "staging", Removed: true})

	if _, ok := h.portForwardRegistry["gone"]; ok {
		t.Error("the forward of the removed context still runs")
	}
	select {
	case <-gone.stopChan:
	default:
		t.Error("the forward's tunnel wasn't told to stop")
	}
	if _, ok := h.portForwardRegistry["kept"]; !ok {
		t.Error("a forward on other clients ended")
	}
	if len(h.portForwardsEnded) != 1 || h.portForwardsEnded[0].view.Ended.Reason != forwardEndClusterRemoved || h.portForwardsEnded[0].view.Ended.Detail != "staging" {
		t.Errorf("ended forwards %+v, want gone with cluster_removed", h.portForwardsEnded)
	}
}

// A forward kept when its context's entry changed still had the old
// clients' ID; when the context was removed later it went on. A removal ends
// every forward on the context.
func TestEndForwardsOf_EndsForwardsKeptOnOlderClients(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	kept := &activePortForward{ID: "kept", PodName: "web-1", stopChan: make(chan struct{}), clients: 7, context: "rv"}
	h.portForwardRegistry["kept"] = kept
	h.EndForwardsOf(k8s.RetiredClients{ID: 7, Context: "rv"})
	h.EndForwardsOf(k8s.RetiredClients{ID: 9, Context: "rv", Removed: true})
	if _, ok := h.portForwardRegistry["kept"]; ok {
		t.Error("the forward on rv still runs after rv was removed")
	}
}

// A removal with no clients ID (the registry had none for the context any
// more) ends the context's forwards by name.
func TestEndForwardsOf_ARemovalWithoutClients(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	h.portForwardRegistry["rv"] = &activePortForward{ID: "rv", PodName: "web-1", stopChan: make(chan struct{}), clients: 7, context: "rv"}
	h.portForwardRegistry["none"] = &activePortForward{ID: "none", PodName: "db-0", stopChan: make(chan struct{})}
	h.EndForwardsOf(k8s.RetiredClients{Context: "rv", Removed: true})
	if _, ok := h.portForwardRegistry["rv"]; ok {
		t.Error("rv's forward still runs after rv was removed")
	}
	if _, ok := h.portForwardRegistry["none"]; !ok {
		t.Error("a forward with no clients ended")
	}
}
