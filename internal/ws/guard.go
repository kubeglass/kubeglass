// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"fmt"
	"net/http"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/session"
)

// CloseContextMismatch is the close code of a WebSocket whose tab shows
// another cluster than the tab's session is on. The reason is
// "context_mismatch: " and the session's cluster, or "context_mismatch"
// alone when the name doesn't fit in a close frame (contextMismatchReason).
// The UI knows it.
const CloseContextMismatch = 4409

// QueryContext is the query parameter in which the UI names the cluster
// the tab shows, on every WebSocket URL.
const QueryContext = middleware.QueryContext

// maxCloseReason is the most a close frame's reason may hold (RFC 6455).
const maxCloseReason = 123

// Refuse upgrades r and closes the connection at once with code and
// reason, which the page can read in its close event. It fits
// middleware.WSRefuser.
func Refuse(w http.ResponseWriter, r *http.Request, code int, reason string) {
	conn, err := getUpgrader().Upgrade(w, r, nil)
	if err != nil {
		return // the upgrader answered with an HTTP error
	}
	_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, fitCloseReason(reason)), time.Now().Add(writeWaitTimeout))
	_ = conn.Close()
}

// fitCloseReason cuts reason to what a close frame holds (maxCloseReason
// bytes), in whole characters: a reason must be valid UTF-8.
func fitCloseReason(reason string) string {
	for len(reason) > maxCloseReason {
		_, size := utf8.DecodeLastRuneInString(reason)
		reason = reason[:len(reason)-size]
	}
	return reason
}

// CloseKubeconfigChanged is the close code of a watch or log stream whose
// clients were built again because their context's entry in the
// kubeconfig changed (RetiredClose): 1012, "service restart", after which
// the page connects again. The reason starts with "kubeconfig_changed".
// Shells stay open then (Hub.CloseRetired).
const CloseKubeconfigChanged = websocket.CloseServiceRestart

// RetiredClose is the close code and reason of a WebSocket whose clients r
// were retired: 4404 and "context_not_found: ..." when the context left
// the kubeconfig, as for a socket refused because the cluster it names
// isn't in the kubeconfig (the shell says so; a watch or log stream opens
// again, on the cluster the session falls back to), or
// CloseKubeconfigChanged when its entry changed.
func RetiredClose(r k8s.RetiredClients) (code int, reason string) {
	if r.Removed {
		return middleware.WSCloseCode(http.StatusNotFound), fitCloseReason(fmt.Sprintf("context_not_found: cluster %q is not in the kubeconfig", r.Context))
	}
	return CloseKubeconfigChanged, fitCloseReason(fmt.Sprintf("kubeconfig_changed: the kubeconfig entry of %q changed", r.Context))
}

// SessionGuard refuses a WebSocket that says (QueryContext) it is for
// another cluster than the one its session is on, so a socket never shows
// one cluster's objects, logs or shell under another's name. It runs after
// the session and clients middleware. Sockets without the parameter pass.
// A socket that names its own cluster (middleware.QueryCluster), such as a
// list's watch of another cluster it shows, is checked against the
// session's cluster too: its clients are for the cluster it names.
func SessionGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		want := r.URL.Query().Get(QueryContext)
		if want == "" {
			next.ServeHTTP(w, r)
			return
		}
		have := ""
		sc := session.GetSessionFromContext(r.Context())
		if c := k8s.ClientsFrom(r.Context()); c != nil && middleware.RequestedCluster(r) == "" {
			have = c.Context
		} else if sc != nil {
			have = sc.Context()
		}
		if have != "" && have != want {
			Refuse(w, r, CloseContextMismatch, contextMismatchReason(have))
			return
		}
		next.ServeHTTP(w, r)
	})
}

// contextMismatchReason is the close reason of a socket refused because its
// session is on cluster have: "context_mismatch: " and the name, or
// "context_mismatch" alone when that is longer than a close frame holds
// (maxCloseReason bytes, about 35 characters of a name outside ASCII). Cut,
// the name would be another cluster's, or none, for the tab to follow;
// without it the UI asks over HTTP, whose 409 names the session's cluster.
func contextMismatchReason(have string) string {
	if reason := "context_mismatch: " + have; len(reason) <= maxCloseReason {
		return reason
	}
	return "context_mismatch"
}
