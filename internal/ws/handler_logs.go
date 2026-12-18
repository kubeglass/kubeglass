// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/util"
)

// maxLogTailLines bounds how much history a log stream starts with, so the
// whole log of a busy pod can't swamp the browser.
const maxLogTailLines = 50_000

const (
	// maxConcurrentPodStreams limits the number of pods that can be streamed
	// simultaneously in a single log streaming request. This prevents a
	// single request from consuming excessive server resources (each pod
	// stream runs in its own goroutine and holds a Kubernetes API connection).
	maxConcurrentPodStreams = 20
)

// HandleLogs - log streaming.

// HandleLogs upgrades an HTTP request to a WebSocket connection and starts
// streaming logs from one or more pods.
//
// Query parameters:
//   - namespace (required): the pod's namespace.
//   - pod (required): pod name(s), comma-separated for multi-pod streaming.
//   - container (optional): container name (defaults to first container).
//   - follow (optional): "true" to follow (tail -f), defaults to "true".
//   - tailLines (optional): lines to start with, defaults to 100; -1 for the whole log.
//   - sinceTime (optional): RFC3339 timestamp filter.
//   - previous (optional): "true" for previous container instance logs.
//
// Examples:
//
//	ws://localhost:8090/ws/logs?namespace=default&pod=nginx-abc123&follow=true&tailLines=200
//	ws://localhost:8090/ws/logs?namespace=default&pod=web-1,web-2,web-3&follow=true
func (h *Handlers) HandleLogs(w http.ResponseWriter, r *http.Request) {
	// validate and parse query parameters.
	namespace := r.URL.Query().Get("namespace")
	podsParam := r.URL.Query().Get("pod")
	container := r.URL.Query().Get("container")
	followStr := r.URL.Query().Get("follow")
	tailStr := r.URL.Query().Get("tailLines")
	sinceStr := r.URL.Query().Get("sinceTime")
	previousStr := r.URL.Query().Get("previous")

	if namespace == "" || podsParam == "" {
		h.logger.Warn().Msg("Missing required query parameters for logs")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "query parameters 'namespace' and 'pod' are required"})
		return
	}

	// Validate Kubernetes names to prevent injection.
	if err := validateK8sName(namespace, "namespace"); err != nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	// Parse pod names once (comma-separated for multi-pod streaming) and reuse
	// for both validation and stream configuration below.
	podNames := strings.Split(podsParam, ",")
	for i := range podNames {
		podNames[i] = strings.TrimSpace(podNames[i])
	}
	for _, pn := range podNames {
		if pn == "" {
			continue
		}
		if err := validateK8sName(pn, "pod"); err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
			return
		}
	}
	if err := validateK8sName(container, "container"); err != nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}

	// Parse follow (default: true). Only "true" and "false" are accepted;
	// any other value is rejected to prevent silent misconfiguration.
	var follow bool
	switch followStr {
	case "", "true":
		follow = true
	case "false":
		follow = false
	default:
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "query parameter 'follow' must be 'true' or 'false'"})
		return
	}

	// Parse tail lines: default 100, -1 for the whole log, at most
	// maxLogTailLines either way. Return 400 on parse failure instead of
	// silently falling back.
	var tailLines *int64
	if tailStr == "-1" {
		n := int64(maxLogTailLines)
		tailLines = &n
	} else if tailStr != "" {
		n, err := strconv.ParseInt(tailStr, 10, 64)
		if err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "query parameter 'tailLines' must be a valid positive integer"})
			return
		}
		if n <= 0 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "query parameter 'tailLines' must be a positive integer"})
			return
		}
		n = min(n, maxLogTailLines)
		tailLines = &n
	} else {
		defaultTail := int64(100)
		tailLines = &defaultTail
	}

	// Parse since time.
	var sinceTime *time.Time
	if sinceStr != "" {
		t, err := time.Parse(time.RFC3339, sinceStr)
		if err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid sinceTime: must be RFC3339 format"})
			return
		}
		sinceTime = &t
	}

	// Parse previous.
	previous := previousStr == "true"

	// Enforce the concurrent pod stream limit to prevent resource exhaustion.
	// Each pod stream runs in its own goroutine and holds a Kubernetes API connection.
	if len(podNames) > maxConcurrentPodStreams {
		h.logger.Warn().
			Int("requested", len(podNames)).
			Int("max", maxConcurrentPodStreams).
			Msg("Too many pods requested for concurrent log streaming")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"error": fmt.Sprintf("too many pods: %d exceeds maximum of %d concurrent pod streams", len(podNames), maxConcurrentPodStreams),
		})
		return
	}

	user := extractAuthUser(r)
	h.logger.Info().
		Str("namespace", namespace).
		Strs("pods", podNames).
		Bool("follow", follow).
		Str("user", user).
		Msg("Logs WebSocket upgrade requested")

	// upgrade HTTP to WebSocket.
	conn, err := getUpgrader().Upgrade(w, r, nil)
	if err != nil {
		h.logger.Error().Err(err).Msg("Failed to upgrade HTTP to WebSocket for logs")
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
	wsConn.SubscribeChannel("logs:" + sessionID)
	if !h.register(wsConn, "log stream connection") {
		return
	}

	// build log stream configurations (one per pod).
	configs := make([]LogStreamConfig, 0, len(podNames))
	for _, podName := range podNames {
		podName = strings.TrimSpace(podName)
		if podName == "" {
			continue
		}
		configs = append(configs, LogStreamConfig{
			Namespace:     namespace,
			PodName:       podName,
			ContainerName: container,
			Follow:        follow,
			TailLines:     tailLines,
			SinceTime:     sinceTime,
			Previous:      previous,
		})
	}

	// create and start the log streamer.
	streamer := NewLogStreamer(sessionID, conn, h.hub, clients.Stream, configs, h.kubeManager.CircuitBreakerFor(clients.Context))

	util.SafeGoNamed("log-stream:"+sessionID, func() {
		defer h.hub.Unregister(sessionID)
		defer streamer.Stop()

		// done is closed when this goroutine exits, signaling runPingPong to stop.
		done := make(chan struct{})
		defer close(done)

		// Start keepalive.
		util.SafeGoNamed("log-stream-pingpong:"+sessionID, func() { h.runPingPong(conn, sessionID, done) })

		// Start streaming (returns immediately - streams run in goroutines).
		// Use sessionContext() instead of r.Context() because r.Context() is tied
		// to the HTTP handler lifecycle and is canceled as soon as the handler
		// returns. sessionContext() ties the lifetime to the server shutdown signal.
		sessionCtx, sessionCancel := h.sessionContext()
		defer sessionCancel()

		streamer.Start(sessionCtx)

		// Block until the client disconnects or all streams end.
		h.waitForClose(conn, streamer.Done())
	})
}
