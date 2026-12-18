// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"

	authenticationv1 "k8s.io/api/authentication/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"
)

// ErrTokenForOtherCluster means a request signed in with a pasted token
// (auth mode "token") asked for another cluster than the token's. The token
// is only ever sent to the API server it was checked against.
var ErrTokenForOtherCluster = errors.New("the token you signed in with is for another cluster")

// userToken is a bearer token the signed-in person gave KubeGlass, and the
// cluster it belongs to.
type userToken struct {
	token   string
	cluster string
}

type userTokenKey struct{}

// WithUserToken returns a context whose requests reach cluster with token as
// the person's own credential: ClientsActingAs then builds clients that send
// it instead of impersonating them, and refuses other clusters.
func WithUserToken(ctx context.Context, token, cluster string) context.Context {
	return context.WithValue(ctx, userTokenKey{}, userToken{token: token, cluster: cluster})
}

func userTokenFrom(ctx context.Context) (userToken, bool) {
	t, ok := ctx.Value(userTokenKey{}).(userToken)
	return t, ok && t.token != ""
}

// TokenIdentity is who the API server says a bearer token belongs to.
type TokenIdentity struct {
	User   string
	Groups []string
	// Cluster is the context the token was checked against, the only one
	// it is sent to.
	Cluster string
}

// ReviewToken asks the current context's API server who token belongs to,
// with a SelfSubjectReview sent with the token itself. An error that
// apierrors.IsUnauthorized accepts means the API server refused the token.
// API servers older than Kubernetes 1.28 have no SelfSubjectReview; for them
// the token is checked with a SelfSubjectAccessReview and the user is named
// after a hash of the token.
func (km *KubeManager) ReviewToken(ctx context.Context, token string) (TokenIdentity, error) {
	cluster := km.CurrentContext()
	c, err := km.clientsWithToken(cluster, userToken{token: token, cluster: cluster}, "", nil, "", nil)
	if err != nil {
		return TokenIdentity{}, err
	}
	review, err := c.Clientset.AuthenticationV1().SelfSubjectReviews().Create(ctx, &authenticationv1.SelfSubjectReview{}, metav1.CreateOptions{})
	if apierrors.IsNotFound(err) {
		_, err = c.Clientset.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, &authorizationv1.SelfSubjectAccessReview{
			Spec: authorizationv1.SelfSubjectAccessReviewSpec{
				ResourceAttributes: &authorizationv1.ResourceAttributes{Verb: "list", Resource: "namespaces"},
			},
		}, metav1.CreateOptions{})
		if err != nil {
			return TokenIdentity{}, fmt.Errorf("checking the token: %w", err)
		}
		return TokenIdentity{User: "token:" + tokenHash(token)[:12], Cluster: cluster}, nil
	}
	if err != nil {
		return TokenIdentity{}, fmt.Errorf("checking the token: %w", err)
	}
	info := review.Status.UserInfo
	if info.Username == "" {
		return TokenIdentity{}, errors.New("the API server returned no user for the token")
	}
	return TokenIdentity{User: info.Username, Groups: info.Groups, Cluster: cluster}, nil
}

// clientsWithToken returns clients for contextName that authenticate with
// the person's token and none of KubeGlass's own credentials. With asUser
// they also impersonate, as kubectl --token --as does, so the API server
// decides whether the token's user may.
func (km *KubeManager) clientsWithToken(contextName string, t userToken, user string, groups []string, asUser string, asGroups []string) (*Clients, error) {
	if contextName == "" {
		contextName = km.CurrentContext()
	}
	if contextName != t.cluster {
		return nil, fmt.Errorf("%w (%s, not %s)", ErrTokenForOtherCluster, t.cluster, contextName)
	}
	base, err := km.contextClients(contextName)
	if err != nil {
		return nil, err
	}

	if asUser != "" {
		user, groups = asUser, asGroups
	}
	sorted := slices.Clone(groups)
	slices.Sort(sorted)
	hash := tokenHash(t.token)
	key := fmt.Sprintf("token %q %d %q %q %q %q", base.Context, base.ID(), hash, user, asUser, sorted)
	if c, ok := userClients.Get(key); ok && base.ID() != 0 {
		return c, nil
	}

	cfg := rest.AnonymousClientConfig(base.Config)
	cfg.BearerToken = t.token
	if asUser != "" {
		cfg.Impersonate = rest.ImpersonationConfig{UserName: asUser, Groups: asGroups}
	}
	c, err := newClients(base.Context, cfg)
	if err != nil {
		return nil, fmt.Errorf("clients for a token: %w", err)
	}
	c.User = user
	c.Groups = sorted
	c.tokenHash = hash
	c.baseID = base.ID()
	if base.ID() != 0 {
		userClients.Set(key, c)
	}
	return c, nil
}

// tokenHash names a token in cache keys without keeping the token itself.
func tokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}
