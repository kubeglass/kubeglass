// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/rs/zerolog"
	authorizationv1 "k8s.io/api/authorization/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

func TestCanI_EchoesSubresourceAndName(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPost(t, router, "/api/v1/authz/can-i",
		`{"checks":[{"verb":"create","resource":"pods","subresource":"exec","namespace":"prod","name":"web-1"},{"verb":"create","resource":"pods","namespace":"prod"}]}`)
	requireStatus(t, rec, http.StatusOK)

	var resp authzBatchResponse
	decodeAPIResponse(t, rec, &resp)
	if len(resp.Results) != 2 {
		t.Fatalf("results = %d, want 2", len(resp.Results))
	}
	if got := resp.Results[0]; got.Subresource != "exec" || got.Name != "web-1" {
		t.Errorf("first result = %+v, want subresource exec and name web-1", got)
	}
	if got := resp.Results[1]; got.Subresource != "" {
		t.Errorf("second result subresource = %q, want empty", got.Subresource)
	}
}

// A permission check canceled because the page moved on is no failure:
// it is logged at debug, not as an error on every page change.
func TestEvaluateSAR_CanceledIsNotAnError(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	var logged bytes.Buffer
	h.logger = zerolog.New(&logged)
	cs := h.kubeManager.Clientset().(*fake.Clientset)
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, context.Canceled
	})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/authz/can-i", nil).WithContext(ctx)
	if res := h.evaluateSAR(req, "jane", authzCheck{Verb: "list", Resource: "pods"}); res.Allowed {
		t.Fatal("a check that didn't run allowed it")
	}
	if strings.Contains(logged.String(), `"level":"error"`) || !strings.Contains(logged.String(), `"level":"debug"`) {
		t.Errorf("logged %s, want debug, not error", logged.String())
	}
}

// A batch whose review failed is not cached: its "not allowed" is no
// answer, and caching it refused the next page's identical batch too, which
// hid a pod's Logs and Shell tabs for minutes after one aborted request.
func TestCanI_FailedReviewIsNotCached(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	cs := h.kubeManager.Clientset().(*fake.Clientset)
	var calls atomic.Int32
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(a ktesting.Action) (bool, runtime.Object, error) {
		if calls.Add(1) == 1 {
			return true, nil, errors.New("the server is currently unable to handle the request")
		}
		review := a.(ktesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		review.Status.Allowed = true
		return true, review, nil
	})
	body := `{"checks":[{"verb":"get","resource":"pods","subresource":"log","namespace":"shop"}]}`

	var first authzBatchResponse
	decodeAPIResponse(t, apiPost(t, router, "/api/v1/authz/can-i", body), &first)
	if first.Results[0].Allowed || first.Results[0].EvaluationError == "" {
		t.Fatalf("first answer = %+v, want a failed check", first.Results[0])
	}
	var second authzBatchResponse
	decodeAPIResponse(t, apiPost(t, router, "/api/v1/authz/can-i", body), &second)
	if !second.Results[0].Allowed {
		t.Fatalf("second answer = %+v, want the review asked again and allowed", second.Results[0])
	}
}

// evaluationErrorRuns numbers the runs of
// TestCanI_ReviewWithAnEvaluationErrorIsNotCached, so that with -count the
// answers canI kept from an earlier run (for 30 seconds, in a cache the
// package shares) aren't served to the next.
var evaluationErrorRuns atomic.Int32

// A review an authorizer couldn't finish (a webhook that timed out) is
// refused with an evaluationError. canI doesn't keep that: the History,
// the Timeline and problem cards would leave out that kind's changes for
// the next 30 seconds.
func TestCanI_ReviewWithAnEvaluationErrorIsNotCached(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset()
	var calls atomic.Int32
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(a ktesting.Action) (bool, runtime.Object, error) {
		review := a.(ktesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		if calls.Add(1) == 1 {
			review.Status.EvaluationError = "webhook authorizer: context deadline exceeded"
		} else {
			review.Status.Allowed = true
		}
		return true, review, nil
	})
	cluster := fmt.Sprintf("cani-evaluation-error-%d", evaluationErrorRuns.Add(1))
	ctx := k8s.WithClients(context.Background(), &k8s.Clients{Context: cluster, User: "alice", Clientset: cs})
	if canI(ctx, "list", "apps", "deployments", "shop") {
		t.Fatal("a review that failed allowed it")
	}
	if !canI(ctx, "list", "apps", "deployments", "shop") {
		t.Fatal("the failed review was kept")
	}
	if !canI(ctx, "list", "apps", "deployments", "shop") || calls.Load() != 2 {
		t.Errorf("%d reviews, want the answer kept after the second", calls.Load())
	}
}

// Under Act As, a permission check on another cluster than the session's
// answers for the user, as whom the request's clients act there, and is
// kept for the user: the answer for the Act As identity on that cluster,
// once the session is there, isn't served from it.
func TestCanI_AnotherClusterAnswersForTheUser(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	reviewing := func(allowed bool) *fake.Clientset {
		cs := fake.NewClientset()
		cs.PrependReactor("create", "selfsubjectaccessreviews", func(a ktesting.Action) (bool, runtime.Object, error) {
			review := a.(ktesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
			review.Status.Allowed = allowed
			return true, review, nil
		})
		return cs
	}
	ask := func(c *k8s.Clients) authzBatchResponse {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/authz/can-i", strings.NewReader(`{"checks":[{"verb":"delete","resource":"pods","namespace":"shop"}]}`))
		req.Header.Set("X-Impersonate-User", "bob")
		ctx := k8s.WithClients(context.WithValue(req.Context(), middleware.ContextKeyUserID, "alice"), c)
		rec := httptest.NewRecorder()
		middleware.ImpersonationMiddleware(http.HandlerFunc(h.handleCanI)).ServeHTTP(rec, req.WithContext(ctx))
		requireStatus(t, rec, http.StatusOK)
		var resp authzBatchResponse
		decodeAPIResponse(t, rec, &resp)
		return resp
	}

	// The clients middleware's: alice's own on a cluster the request names.
	mine := ask(&k8s.Clients{Context: "cani-other", User: "alice", Clientset: reviewing(true)})
	if mine.User != "alice" || !mine.Results[0].Allowed {
		t.Fatalf("on another cluster: %+v, want alice's answer, allowed", mine)
	}
	// bob's, once the session is on that cluster.
	bobs := ask(&k8s.Clients{Context: "cani-other", User: "bob", ActAs: true, Clientset: reviewing(false)})
	if bobs.User != "bob" || bobs.Results[0].Allowed {
		t.Errorf("as bob: %+v, want bob's own answer, refused", bobs)
	}
}
