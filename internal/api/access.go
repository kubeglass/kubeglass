// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/util"
)

// accessCache remembers access review answers per user for a short time,
// so filtering shared data does not send a review for every item.
var accessCache = util.NewTTLCache[bool](30*time.Second, 20000)

// canI reports whether the request's user may perform verb on
// group/resource in namespace ("" for all namespaces or cluster-scoped).
// It is for data KubeGlass holds itself (caches, background scans), where
// the API server cannot apply the user's RBAC for us. In local mode, and
// when no clients are attached to ctx, the answer is always yes.
func canI(ctx context.Context, verb, group, resource, namespace string) bool {
	c := k8s.ClientsFrom(ctx)
	if c == nil || k8s.IsLocalUser(c.User) {
		return true
	}
	// By the clients' BaseID too: a context pointed at another cluster gets
	// new clients, and the answer was the old cluster's.
	key := strings.Join([]string{c.Context, strconv.FormatUint(c.BaseID(), 10), c.Identity(), verb, group, resource, namespace}, "\x00")
	if ok, hit := accessCache.Get(key); hit {
		return ok
	}
	review := &authorizationv1.SelfSubjectAccessReview{
		Spec: authorizationv1.SelfSubjectAccessReviewSpec{
			ResourceAttributes: &authorizationv1.ResourceAttributes{
				Verb: verb, Group: group, Resource: resource, Namespace: namespace,
			},
		},
	}
	res, err := c.Clientset.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, review, metav1.CreateOptions{})
	allowed := err == nil && res.Status.Allowed
	// A review an authorizer couldn't finish (a webhook that timed out)
	// is no answer, so the next check asks again.
	if err == nil && res.Status.EvaluationError == "" {
		accessCache.Set(key, allowed)
	}
	return allowed
}

// requireAccess writes a 403 and returns false unless canI allows it.
func requireAccess(w http.ResponseWriter, r *http.Request, verb, group, resource, namespace string) bool {
	if canI(r.Context(), verb, group, resource, namespace) {
		return true
	}
	what := resource
	if group != "" {
		what = resource + "." + group
	}
	writeError(w, r, http.StatusForbidden, ErrCodeForbidden, "you are not allowed to "+verb+" "+what)
	return false
}

// clusterWide guards data KubeGlass gathers with its own identity across
// the whole cluster (metrics, Prometheus, Alertmanager, alerts): only users
// who can list pods in every namespace see it.
func clusterWide(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireAccess(w, r, "list", "", "pods", "") {
			next(w, r)
		}
	}
}
