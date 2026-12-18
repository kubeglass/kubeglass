// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/kubeglass/kubeglass/internal/util"
)

// ErrActAsForbidden means the signed-in user may not impersonate the
// identity they asked to act as.
var ErrActAsForbidden = errors.New("not allowed to act as this identity")

// actAsAllowed caches successful Act As checks, per clients they were made
// with, so that every request doesn't repeat them. Denials aren't cached, so a new RoleBinding takes
// effect on the next request.
var actAsAllowed = util.NewTTLCache[bool](time.Minute, 1000)

// ClientsActingAs returns clients for contextName acting as asUser and
// asGroups on behalf of user, the way kubectl --as does. When asUser is
// empty they act as user.
//
// KubeGlass's own credentials may impersonate anyone, so the API server
// can't be left to judge this: first the signed-in user's own clients ask
// the API server whether that user may impersonate the target. In local
// mode the clients use the kubeconfig's credentials, and the API server
// checks those directly.
//
// When ctx carries the person's own token (WithUserToken), the clients send
// that token instead of impersonating, and only to the token's cluster.
func (km *KubeManager) ClientsActingAs(ctx context.Context, contextName, user string, groups []string, asUser string, asGroups []string) (*Clients, error) {
	if t, ok := userTokenFrom(ctx); ok {
		if asUser == "" {
			return km.clientsWithToken(contextName, t, user, groups, "", nil)
		}
		if IsLocalUser(asUser) {
			return nil, fmt.Errorf("%w: %q", ErrActAsForbidden, asUser)
		}
		// The token's own clients ask, as for impersonated users: clients
		// acting as someone are keyed by that identity in caches, so a
		// cached answer could otherwise reach a token that may not.
		own, err := km.clientsWithToken(contextName, t, user, groups, "", nil)
		if err != nil {
			return nil, err
		}
		if err := authorizeActAs(ctx, own, user, asUser, asGroups); err != nil {
			return nil, err
		}
		return actingAs(km.clientsWithToken(contextName, t, user, groups, asUser, asGroups))
	}
	if asUser == "" {
		return km.ClientsFor(contextName, user, groups)
	}
	if IsLocalUser(asUser) {
		return nil, fmt.Errorf("%w: %q", ErrActAsForbidden, asUser)
	}
	if !IsLocalUser(user) {
		own, err := km.ClientsFor(contextName, user, groups)
		if err != nil {
			return nil, err
		}
		if err := authorizeActAs(ctx, own, user, asUser, asGroups); err != nil {
			return nil, err
		}
	}
	return actingAs(km.ClientsFor(contextName, asUser, asGroups))
}

// actingAs is c marked as acting as the Act As identity (Clients.ActAs). c
// may be cached and shared with that identity's own requests, so it is a
// copy.
func actingAs(c *Clients, err error) (*Clients, error) {
	if err != nil {
		return nil, err
	}
	marked := *c
	marked.ActAs = true
	return &marked, nil
}

// authorizeActAs asks the API server, with own (the signed-in user's own
// clients), whether user may impersonate asUser and asGroups.
func authorizeActAs(ctx context.Context, own *Clients, user, asUser string, asGroups []string) error {
	sorted := slices.Clone(asGroups)
	slices.Sort(sorted)
	// By the clients' BaseID too: a context pointed at another cluster
	// (FollowKubeconfig) gets new clients, and the answer was the old one's.
	key := fmt.Sprintf("%q %d %q %q %q", own.Context, own.BaseID(), own.Identity(), asUser, sorted)
	if _, ok := actAsAllowed.Get(key); ok {
		return nil
	}

	targets := []authorizationv1.ResourceAttributes{{Verb: "impersonate", Resource: "users", Name: asUser}}
	if strings.HasPrefix(asUser, "system:serviceaccount:") {
		// Kubernetes checks service accounts as serviceaccounts in their
		// namespace, not as users.
		parts := strings.SplitN(strings.TrimPrefix(asUser, "system:serviceaccount:"), ":", 2)
		if len(parts) == 2 {
			targets[0] = authorizationv1.ResourceAttributes{Verb: "impersonate", Resource: "serviceaccounts", Namespace: parts[0], Name: parts[1]}
		}
	}
	for _, g := range asGroups {
		targets = append(targets, authorizationv1.ResourceAttributes{Verb: "impersonate", Resource: "groups", Name: g})
	}

	for i := range targets {
		review, err := own.Clientset.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx,
			&authorizationv1.SelfSubjectAccessReview{
				Spec: authorizationv1.SelfSubjectAccessReviewSpec{ResourceAttributes: &targets[i]},
			}, metav1.CreateOptions{})
		if err != nil {
			return fmt.Errorf("checking whether %q may act as %q: %w", user, asUser, err)
		}
		if !review.Status.Allowed {
			return fmt.Errorf("%w: %s may not impersonate %s %q", ErrActAsForbidden, user, targets[i].Resource, targets[i].Name)
		}
	}
	actAsAllowed.Set(key, true)
	return nil
}
