// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/google/uuid"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/util"
)

// fieldSelectorAllowlist defines the set of characters permitted in Kubernetes
// field selectors. Using a positive allowlist (rather than a blocklist of
// dangerous characters) ensures any novel injection vector is automatically
// rejected. Valid field selectors contain: alphanumerics, dots (field paths),
// hyphens, underscores, slashes, commas (multi-selector), equals signs,
// exclamation marks (!=), and colons, which RBAC objects' names have
// (metadata.name=system:node for an object's page).
var fieldSelectorAllowlist = regexp.MustCompile(`^[a-zA-Z0-9_.\-/,!=:]+$`)

// HandleWatch - Kubernetes resource watching.

// HandleWatch upgrades an HTTP request to a WebSocket connection and starts
// watching Kubernetes resources for changes.
//
// Query parameters:
//   - resource (required): resource type (e.g., "pods", "deployments", "events").
//   - group (optional): API group (e.g., "apps"). Empty for core resources.
//   - version (optional): API version (defaults to "v1").
//   - namespace (optional): namespace filter. Empty for cluster-wide watching.
//   - labelSelector (optional): label selector (e.g., "app=nginx").
//   - fieldSelector (optional): field selector (e.g., "status.phase=Running").
//   - debounce (optional): coalescing window in milliseconds, at least 50 (default: 100).
//   - listVersion (optional): the listVersion of the list the browser has
//     (GET /api/v1/objects/...). When the watch would start with the same
//     objects, or can start at that list's resource version, it sends
//     resource_watch_resumed instead of a snapshot.
//
// Examples:
//
//	ws://localhost:8090/ws/watch?resource=pods&namespace=default
//	ws://localhost:8090/ws/watch?resource=deployments&group=apps&namespace=kube-system
func (h *Handlers) HandleWatch(w http.ResponseWriter, r *http.Request) {
	// validate and parse query parameters.
	resource := r.URL.Query().Get("resource")
	group := r.URL.Query().Get("group")
	version := r.URL.Query().Get("version")
	namespace := r.URL.Query().Get("namespace")
	labelSelector := r.URL.Query().Get("labelSelector")
	fieldSelector := r.URL.Query().Get("fieldSelector")
	debounceStr := r.URL.Query().Get("debounce")
	since := k8s.ParseListVersion(r.URL.Query().Get("listVersion"))

	if resource == "" {
		h.logger.Warn().Msg("Missing required 'resource' parameter for watch")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "query parameter 'resource' is required"})
		return
	}

	// Validate Kubernetes names to prevent injection.
	for _, v := range []struct{ val, label string }{
		{resource, "resource"},
		{group, "group"},
		{version, "version"},
		{namespace, "namespace"},
	} {
		if err := validateK8sName(v.val, v.label); err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
			return
		}
	}

	// Validate selector lengths to prevent abuse via pathologically long
	// query strings. 1024 bytes is well above any realistic selector.
	const maxSelectorLen = 1024
	if len(labelSelector) > maxSelectorLen {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": fmt.Sprintf("labelSelector exceeds maximum length (%d bytes)", maxSelectorLen)})
		return
	}
	if len(fieldSelector) > maxSelectorLen {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": fmt.Sprintf("fieldSelector exceeds maximum length (%d bytes)", maxSelectorLen)})
		return
	}

	// Validate fieldSelector: use a positive allowlist of characters that can
	// appear in Kubernetes field selectors. Valid field selectors follow the
	// format "field.path=value" or "field.path!=value", comma-separated.
	// Using an allowlist (rather than a blocklist of dangerous characters)
	// ensures that any novel injection vector using unexpected characters is
	// automatically rejected.
	if fieldSelector != "" {
		if !fieldSelectorAllowlist.MatchString(fieldSelector) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid fieldSelector: contains disallowed characters"})
			return
		}
	}

	if version == "" {
		version = "v1"
	}

	// debounce (milliseconds) sets the coalescing window, at least 50ms.
	window := defaultCoalesceWindow
	if debounceStr != "" {
		if ms, err := strconv.Atoi(debounceStr); err == nil && ms >= 0 {
			window = time.Duration(max(ms, 50)) * time.Millisecond
		}
	}

	user := extractAuthUser(r)
	h.logger.Info().
		Str("resource", resource).
		Str("group", group).
		Str("version", version).
		Str("namespace", namespace).
		Str("user", user).
		Msg("Watch WebSocket upgrade requested")

	// upgrade HTTP to WebSocket.
	conn, err := getUpgrader().Upgrade(w, r, nil)
	if err != nil {
		h.logger.Error().Err(err).Msg("Failed to upgrade HTTP to WebSocket for watch")
		return
	}
	conn.SetReadLimit(maxMessageSize)
	suppressCloseLog(conn)

	sessionID := uuid.New().String()

	// register the connection.
	clients := h.requestClients(r.Context())
	wsConn := NewConnection(sessionID, conn)
	wsConn.UserID = user
	wsConn.SignIn = middleware.SignInSession(r.Context())
	wsConn.Clients, wsConn.Context = clients.BaseID(), clientsContext(h, clients)
	wsConn.SubscribeChannel("watch:" + sessionID)
	if !h.register(wsConn, "watch connection") {
		return
	}

	// create and start the resource watcher.
	watchCfg := WatchConfig{
		GVR: schema.GroupVersionResource{
			Group:    group,
			Version:  version,
			Resource: resource,
		},
		Namespace:      namespace,
		LabelSelector:  labelSelector,
		FieldSelector:  fieldSelector,
		CoalesceWindow: window,
		Since:          since,
	}

	watcher := NewResourceWatcher(sessionID, conn, h.hub, clients.Dynamic, []WatchConfig{watchCfg}, h.kubeManager.CircuitBreakerFor(clients.Context)).
		WithCache(h.kubeManager.ListCache(), clients)

	util.SafeGoNamed("resource-watch:"+sessionID, func() {
		defer h.hub.Unregister(sessionID)
		defer watcher.Stop()

		// done is closed when this goroutine exits, signaling runPingPong to stop.
		done := make(chan struct{})
		defer close(done)

		util.SafeGoNamed("resource-watch-pingpong:"+sessionID, func() { h.runPingPong(conn, sessionID, done) })

		// Use sessionContext() instead of r.Context() because r.Context() is tied
		// to the HTTP handler lifecycle and is canceled as soon as the handler
		// returns. sessionContext() ties the lifetime to the server shutdown signal.
		sessionCtx, sessionCancel := h.sessionContext()
		defer sessionCancel()

		if err := watcher.Start(sessionCtx); err != nil {
			h.logger.Error().Err(err).Str("session_id", sessionID).Msg("Failed to start resource watcher")
			return
		}

		h.waitForClose(conn, watcher.Done())
	})
}
