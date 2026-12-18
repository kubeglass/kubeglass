// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"slices"
	"testing"

	authorizationv1 "k8s.io/api/authorization/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

// forbidNodes makes listing nodes fail with 403 and answers access reviews
// the same way, like view-only kubeconfig credentials.
func forbidNodes(t *testing.T, h *Handler) {
	t.Helper()
	cs, ok := h.kubeManager.Clientset().(*fake.Clientset)
	if !ok {
		t.Fatal("test handler does not use a fake clientset")
	}
	cs.PrependReactor("list", "nodes", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "nodes"}, "", nil)
	})
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		review := a.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		review.Status.Allowed = review.Spec.ResourceAttributes.Resource != "nodes"
		return true, review, nil
	})
}

func TestDashboardSummaryReportsForbiddenSections(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	forbidNodes(t, h)

	rec := apiGet(t, router, "/api/v1/dashboard/summary")
	requireStatus(t, rec, http.StatusOK)
	var summary DashboardSummary
	decodeAPIResponse(t, rec, &summary)
	if !slices.Equal(summary.Unavailable, []string{"nodes"}) {
		t.Fatalf("unavailable = %v, want [nodes]", summary.Unavailable)
	}
}

func TestCanIChecksKubeconfigCredentialsInLocalMode(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	forbidNodes(t, h)

	rec := apiPost(t, router, "/api/v1/authz/can-i",
		`{"checks":[{"verb":"list","resource":"nodes"},{"verb":"list","resource":"pods"}]}`)
	requireStatus(t, rec, http.StatusOK)
	var resp authzBatchResponse
	decodeAPIResponse(t, rec, &resp)
	if len(resp.Results) != 2 || resp.Results[0].Allowed || !resp.Results[1].Allowed {
		t.Fatalf("results = %+v, want nodes denied and pods allowed", resp.Results)
	}
}
