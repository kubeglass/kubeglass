// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"testing"

	"helm.sh/helm/v4/pkg/action"
	"helm.sh/helm/v4/pkg/kube"
)

// Helm's fake kube client never asks for a waiter, so a missing wait
// strategy only fails against a real cluster.
func TestHelmActionsSetWaitStrategy(t *testing.T) {
	t.Parallel()
	ac := &action.Configuration{}
	if got := newRollback(ac, 2).WaitStrategy; got != kube.HookOnlyStrategy {
		t.Errorf("rollback wait strategy = %q, want %q", got, kube.HookOnlyStrategy)
	}
	if got := newUninstall(ac).WaitStrategy; got != kube.HookOnlyStrategy {
		t.Errorf("uninstall wait strategy = %q, want %q", got, kube.HookOnlyStrategy)
	}
	if kube.ManagedFieldsManager != "helm" {
		t.Errorf("field manager = %q, want helm so releases installed with the helm CLI can be changed", kube.ManagedFieldsManager)
	}
	if got := newRollback(ac, 2).Version; got != 2 {
		t.Errorf("rollback version = %d, want 2", got)
	}
}
