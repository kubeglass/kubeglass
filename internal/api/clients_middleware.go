// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/rs/zerolog/log"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"

	"github.com/kubeglass/kubeglass/internal/audit"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/session"
	"github.com/kubeglass/kubeglass/internal/util"
)

// ClientsMiddleware stores the request's Kubernetes clients in its context:
// the cluster the session has selected, or the one the request names
// (middleware.RequestedCluster), acting as the signed-in user, or as the
// identity they chose with Act As, if they may. Act As is the session's
// cluster's, where it was chosen: another cluster a request names is read
// and changed as the user. It runs after auth and the session middleware.
func ClientsMiddleware(km *k8s.KubeManager, sessions *session.Registry) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			user := middleware.GetUserID(r.Context())
			groups := middleware.GetUserGroups(r.Context())
			sc := session.GetSessionFromContext(r.Context())
			contextName := ""
			if sc != nil {
				contextName = sc.Context()
			}

			asUser, asGroups := middleware.ActAs(r.Context())
			if err := middleware.ClusterConflict(r); err != nil {
				refuseClients(w, r, http.StatusBadRequest, ErrCodeInvalidParam, err.Error())
				return
			}
			// A request that names a cluster, even its session's, never
			// falls back to another one.
			if named := middleware.RequestedCluster(r); named != "" {
				if !refuseContextMismatch(w, r, contextName) {
					namedClusterClients(w, r, km, named, contextName, next)
				}
				return
			}
			c, err := km.ClientsActingAs(r.Context(), contextName, user, groups, asUser, asGroups)
			if errors.Is(err, k8s.ErrContextNotFound) && contextName != "" {
				// The context was removed from the kubeconfig; go back to
				// the default one.
				log.Warn().Str("context", contextName).Msg("Session context no longer exists; using the default context")
				if sessions != nil && sc != nil {
					_, _ = sessions.SwitchContext(sc.SessionID, km.CurrentContext())
				}
				c, err = km.ClientsActingAs(r.Context(), "", user, groups, asUser, asGroups)
			}
			if errors.Is(err, k8s.ErrActAsForbidden) {
				refuseClients(w, r, http.StatusForbidden, ErrCodeActAsForbidden, err.Error())
				return
			}
			if errors.Is(err, k8s.ErrTokenForOtherCluster) {
				refuseClients(w, r, http.StatusForbidden, ErrCodeTokenOtherCluster, err.Error())
				return
			}
			if err != nil {
				log.Error().Err(err).Str("user", user).Str("context", contextName).Msg("Failed to build Kubernetes clients for request")
				refuseClients(w, r, http.StatusInternalServerError, ErrCodeInternalError, "failed to connect to the cluster for this request")
				return
			}
			if refuseContextMismatch(w, r, c.Context) {
				return
			}
			// Someone is using this cluster, so background checks may run its
			// credential plugin from now on.
			if contextName != "" {
				km.MarkOpened(contextName)
			}
			serveWithClients(w, r, c, next)
		})
	}
}

// serveWithClients serves r with clients c. After a request that may
// change something, the lists kept for c's identity (listFromAPIServer)
// are forgotten, so its next lists show the change.
func serveWithClients(w http.ResponseWriter, r *http.Request, c *k8s.Clients, next http.Handler) {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
	default:
		defer forgetSharedLists(c)
	}
	next.ServeHTTP(w, r.WithContext(k8s.WithClients(r.Context(), c)))
}

// SessionStartCheck is the session.StartCheck of a server with km: a new
// session may start on the cluster its tab names when a switch there
// would be allowed and clients for it can be built for the request's
// identity. A switch needs KubeGlass outside a cluster (in one there is
// only its own) and the context in the kubeconfig; the clients follow the
// identity's rules, as every request's do: a pasted token goes only to
// the cluster it was checked against, and Act As must be allowed there.
func SessionStartCheck(km *k8s.KubeManager) session.StartCheck {
	return func(r *http.Request, name string) bool {
		if km == nil || km.IsInCluster() || validateContextName(name) != nil {
			return false
		}
		_, err := clusterClients(r.Context(), km, name)
		if err != nil {
			log.Debug().Err(err).Str("context", name).Msg("A new session can't start on the cluster its tab names; it starts on the default one")
		}
		return err == nil
	}
}

// ErrCodeContextMismatch is the error of a request whose tab shows another
// cluster than its session is on.
const ErrCodeContextMismatch = "context_mismatch"

// contextMismatchResponse is the 409 answer to such a request. Context is
// the session's cluster, which the tab then shows.
type contextMismatchResponse struct {
	Error   string `json:"error"`
	Message string `json:"message"`
	Context string `json:"context"`
}

// refuseContextMismatch answers r with 409 when it says
// (middleware.HeaderContext) that its tab shows another cluster than
// session, the cluster its session is on (or, for a request that names
// none, its clients are for), and reports whether it did. A session that
// was replaced starts on the default cluster, so a change made on one
// cluster's page would otherwise reach another. Switching cluster is how a
// tab moves its session, so it passes.
func refuseContextMismatch(w http.ResponseWriter, r *http.Request, session string) bool {
	tab, ok := middleware.HeaderName(r.Header.Get(middleware.HeaderContext))
	if !ok {
		refuseClients(w, r, http.StatusBadRequest, ErrCodeInvalidParam,
			fmt.Sprintf("the %s header isn't a cluster name: its encoded value doesn't decode to UTF-8 without control characters", middleware.HeaderContext))
		return true
	}
	if tab == "" || session == "" || tab == session || isContextSwitch(r) {
		return false
	}
	writeJSON(w, http.StatusConflict, contextMismatchResponse{
		Error:   ErrCodeContextMismatch,
		Message: fmt.Sprintf("This tab shows %s, but its session is on %s.", tab, session),
		Context: session,
	})
	return true
}

// isContextSwitch reports whether r is PUT /api/v1/contexts/{name}/switch.
// It reads the path as sent, as the router does: a / in a name, as in an
// EKS ARN, comes as %2F.
func isContextSwitch(r *http.Request) bool {
	rest, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v1/contexts/")
	name, ok2 := strings.CutSuffix(rest, "/switch")
	return r.Method == http.MethodPut && ok && ok2 && name != "" && !strings.Contains(name, "/")
}

// namedClusterClients serves r with clients for the cluster it names, as
// the user, or as their Act As identity when it is the session's cluster
// (session; "" for the default one). The session stays where it is, and
// a cluster that isn't in the kubeconfig is an error: the request never
// falls back to another cluster, so a change meant for one can't reach
// another.
func namedClusterClients(w http.ResponseWriter, r *http.Request, km *k8s.KubeManager, name, session string, next http.Handler) {
	if err := validateContextName(name); err != nil {
		refuseClients(w, r, http.StatusBadRequest, ErrCodeInvalidParam, err.Error())
		return
	}
	if session == "" {
		session = km.CurrentContext()
	}
	var c *k8s.Clients
	var err error
	if name == session {
		c, err = clusterClients(r.Context(), km, name)
	} else {
		c, err = km.ClientsActingAs(r.Context(), name, middleware.GetUserID(r.Context()), middleware.GetUserGroups(r.Context()), "", nil)
	}
	switch {
	case errors.Is(err, k8s.ErrContextNotFound):
		refuseClients(w, r, http.StatusNotFound, ErrCodeContextNotFound, fmt.Sprintf("cluster %q is not in the kubeconfig", name))
		return
	case errors.Is(err, k8s.ErrActAsForbidden):
		refuseClients(w, r, http.StatusForbidden, ErrCodeActAsForbidden, err.Error())
		return
	case errors.Is(err, k8s.ErrTokenForOtherCluster):
		// As for a session switched to that cluster: a pasted token only goes to its own.
		refuseClients(w, r, http.StatusForbidden, ErrCodeTokenOtherCluster, err.Error())
		return
	case err != nil:
		log.Error().Err(err).Str("user", middleware.GetUserID(r.Context())).Str("context", name).Msg("Failed to build Kubernetes clients for a named cluster")
		refuseClients(w, r, http.StatusInternalServerError, ErrCodeInternalError, fmt.Sprintf("failed to connect to cluster %q for this request", name))
		return
	}
	km.MarkOpened(name)
	serveWithClients(w, r, c, next)
}

// refuseClients answers r with an HTTP error, or a WebSocket with the
// matching close code (middleware.WSCloseCode) and the error code and
// message as the reason ("act_as_forbidden: ..."), which the page can
// read: a browser sees an HTTP error before the upgrade only as a failed
// connection, and a 403 may be Act As or a token for another cluster.
func refuseClients(w http.ResponseWriter, r *http.Request, status int, code, message string) {
	if middleware.RefuseWS(w, r, middleware.WSCloseCode(status), code+": "+message) {
		return
	}
	writeError(w, r, status, code, message)
}

// clusterClients returns clients for a named cluster, acting as the user of
// the request that ctx belongs to.
func clusterClients(ctx context.Context, km *k8s.KubeManager, name string) (*k8s.Clients, error) {
	asUser, asGroups := middleware.ActAs(ctx)
	return km.ClientsActingAs(ctx, name, middleware.GetUserID(ctx), middleware.GetUserGroups(ctx), asUser, asGroups)
}

// everyClusterClients returns clients for name, one of the clusters a
// page about every cluster checks (the cluster switcher, Other clusters,
// the Clusters page), acting as the request's user. Act As belongs to the
// session's cluster, where it was chosen, and the page ends it on a
// switch; so every other cluster is checked as the user themselves, as
// switching to it would show it, also when the request names one of them.
// The request's own clients are used for the cluster they are for: they
// follow the same rule.
func everyClusterClients(ctx context.Context, km *k8s.KubeManager, name string) (*k8s.Clients, error) {
	if c := k8s.ClientsFrom(ctx); c != nil && (c.Context == name || (c.Context == "" && name == km.CurrentContext())) {
		return c, nil
	}
	if name == sessionCluster(ctx, km) {
		return clusterClients(ctx, km, name)
	}
	return km.ClientsActingAs(ctx, name, middleware.GetUserID(ctx), middleware.GetUserGroups(ctx), "", nil)
}

// sessionCluster is the cluster the request's session is on, the default
// one when it has none.
func sessionCluster(ctx context.Context, km *k8s.KubeManager) string {
	if sc := session.GetSessionFromContext(ctx); sc != nil && sc.Context() != "" {
		return sc.Context()
	}
	return km.CurrentContext()
}

// everyClusterIdentity names who a request about every cluster acts as,
// for keying what it finds: the session's cluster, where the Act As
// identity applies (everyClusterClients), that identity, the identity of
// the request's clients, and the signed-in user's, as whom the other
// clusters are checked.
func everyClusterIdentity(ctx context.Context, km *k8s.KubeManager) string {
	asUser, asGroups := middleware.ActAs(ctx)
	return fmt.Sprintf("%q %q %q %q %q %q", sessionCluster(ctx, km), asUser, asGroups, requestIdentity(ctx), middleware.GetUserID(ctx), middleware.GetUserGroups(ctx))
}

// noClientsText is what a fleet or problems entry says when it has no
// clients for a cluster: a pasted token's own reason, so the page can say
// it, or otherwise text.
func noClientsText(err error, text string) string {
	if errors.Is(err, k8s.ErrTokenForOtherCluster) {
		return k8s.ErrTokenForOtherCluster.Error()
	}
	return text
}

// What a check of a cluster for a page about every cluster says when it
// got no further than its first request with an answer: the API server
// refused the credentials (401), refused to let them act for the user (403
// on impersonate), refused the identity (403), or didn't answer. The other
// reasons are in unreached.go; the page puts each in its own words
// (web/src/components/fleet/fleetRows.ts).
const (
	clusterRefusedCredentials = "the cluster refused the credentials"                         //nolint:gosec // G101: a message, not a credential
	clusterMayNotActForYou    = "KubeGlass's credentials for the cluster may not act for you" //nolint:gosec // G101: a message, not a credential
	clusterRefusedUser        = "the cluster refused this user"
	clusterNoAnswer           = "the cluster didn't answer"
)

// refusedImpersonation reports whether err is the API server's refusal to
// let the credentials act as someone: a 403 that says they "cannot
// impersonate", or that is about the users, groups or ServiceAccounts
// impersonated rather than about what was asked for.
func refusedImpersonation(err error) bool {
	var status apierrors.APIStatus
	if !apierrors.IsForbidden(err) || !errors.As(err, &status) {
		return false
	}
	s := status.Status()
	if strings.Contains(s.Message, "cannot impersonate") {
		return true
	}
	if s.Details == nil {
		return false
	}
	switch s.Details.Kind {
	case "users", "groups", "serviceaccounts":
		return true
	}
	return false
}

// requestIdentity is the Identity of the request's clients, for keying
// results cached per user.
func requestIdentity(ctx context.Context) string {
	if c := k8s.ClientsFrom(ctx); c != nil {
		return c.Identity()
	}
	return ""
}

// appliedActAs is the identity the user chose with Act As when the
// request's clients act as it, on the session's cluster only, or "" and
// nil (audit.ActingAs, which the audit log records with each change).
// Without clients (handlers built for tests) nobody is acted as.
func appliedActAs(ctx context.Context) (string, []string) {
	return audit.ActingAs(ctx)
}

// requestUser names who the request's clients act as: the Act As
// identity (appliedActAs), or else the signed-in user, "local-user" when
// nobody signs in.
func requestUser(r *http.Request) (string, []string) {
	if asUser, asGroups := appliedActAs(r.Context()); asUser != "" {
		return asUser, asGroups
	}
	return getUserFromContext(r)
}

// requestClientset returns the request's clientset, or fallback when the
// request carries none (handlers built with fixed clients in tests).
func requestClientset(ctx context.Context, fallback kubernetes.Interface) kubernetes.Interface {
	if c := k8s.ClientsFrom(ctx); c != nil {
		return c.Clientset
	}
	return fallback
}

// requestDynamic is requestClientset for the dynamic client.
func requestDynamic(ctx context.Context, fallback dynamic.Interface) dynamic.Interface {
	if c := k8s.ClientsFrom(ctx); c != nil {
		return c.Dynamic
	}
	return fallback
}

// contextDiscovery holds API discovery for clusters other than the default
// one, for sessions that switched to them, by cluster and the clients'
// BaseID: clients built again for a changed kubeconfig entry discover
// again.
var contextDiscovery = util.NewTTLCache[*k8s.ResourceDiscovery](5*time.Minute, 50)

// requestDiscovery returns API discovery for the request's cluster. def is
// the discovery of the default cluster, which the server keeps refreshed.
func requestDiscovery(ctx context.Context, km *k8s.KubeManager, def *k8s.ResourceDiscovery) *k8s.ResourceDiscovery {
	c := k8s.ClientsFrom(ctx)
	if c == nil || km == nil || def == nil || c.Context == km.CurrentContext() {
		return def
	}
	key := clientsKey(c)
	if d, ok := contextDiscovery.Get(key); ok {
		return d
	}
	// Discovery is the same for every user, so KubeGlass's own clients do.
	own, err := km.ClientsFor(c.Context, "", nil)
	if err != nil {
		return k8s.NewResourceDiscovery(c.Clientset)
	}
	d := k8s.NewResourceDiscovery(own.Clientset)
	rctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if err := d.Refresh(rctx); err == nil {
		contextDiscovery.Set(key, d)
	}
	return d
}

// clientsKey names c's cluster and the clients it was built from (BaseID),
// for keying what is found with KubeGlass's own clients for it.
func clientsKey(c *k8s.Clients) string {
	return fmt.Sprintf("%s\x00%d", c.Context, c.BaseID())
}

// contextDetectors holds provider detection for clusters other than the
// default one, by clientsKey.
var contextDetectors = util.NewTTLCache[*k8s.ProviderDetector](10*time.Minute, 50)

// detectorFor returns provider detection for the request's cluster.
func (h *Handler) detectorFor(ctx context.Context) *k8s.ProviderDetector {
	c := k8s.ClientsFrom(ctx)
	if c == nil || h.providerDetector == nil || c.Context == h.kubeManager.CurrentContext() {
		return h.providerDetector
	}
	key := clientsKey(c)
	if pd, ok := contextDetectors.Get(key); ok {
		return pd
	}
	own, err := h.kubeManager.ClientsFor(c.Context, "", nil)
	if err != nil {
		return nil
	}
	pd := k8s.NewProviderDetector(own.Clientset, requestDiscovery(ctx, h.kubeManager, h.discovery))
	dctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if _, err := pd.Detect(dctx); err != nil {
		return nil
	}
	contextDetectors.Set(key, pd)
	return pd
}
