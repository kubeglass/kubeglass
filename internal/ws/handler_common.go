// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/auth"
	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/nodeshell"
	"github.com/kubeglass/kubeglass/internal/util"
)

// validateK8sName delegates to the shared util.ValidateK8sName for RFC 1123
// DNS subdomain validation. This wrapper preserves the local function signature
// used throughout the WebSocket handlers.
func validateK8sName(value, label string) error {
	return util.ValidateK8sName(value, label)
}

// allowedOrigins are the other origins whose pages may open WebSockets,
// from the cors_allowed_origins setting (SetAllowedOrigins).
var allowedOrigins atomic.Pointer[[]string]

// SetAllowedOrigins sets the origins whose pages may open WebSockets
// besides KubeGlass's own (config's CORSOrigins).
func SetAllowedOrigins(origins []string) {
	origins = slices.Clone(origins)
	allowedOrigins.Store(&origins)
}

func corsAllowedOrigins() []string {
	if o := allowedOrigins.Load(); o != nil {
		return *o
	}
	return nil
}

// WebSocket upgrader: the configuration every handler shares.
//
// Security considerations:
//   - CheckOrigin accepts an upgrade with no Origin, one from the page's own
//     host and port, and the origins in KUBEGLASS_CORS_ALLOWED_ORIGINS. A
//     development build also accepts localhost on any port.
//   - The read and write buffers are 4 KB each. A larger message still goes
//     through; the sizes fit a typical JSON message.
//   - HandshakeTimeout (10 seconds) bounds a slow upgrade.

// getUpgrader returns a fresh websocket.Upgrader with the standard KubeGlass
// configuration. A function is used instead of a package-level var to ensure
// the upgrader is immutable from outside the package - callers receive a new
// instance each time.
func getUpgrader() *websocket.Upgrader {
	return &websocket.Upgrader{
		ReadBufferSize:   upgraderReadBufferSize,
		WriteBufferSize:  upgraderWriteBufferSize,
		HandshakeTimeout: handshakeTimeout,

		// CheckOrigin validates the request Origin header. Behind a reverse
		// proxy on another host, list the UI's origin in
		// KUBEGLASS_CORS_ALLOWED_ORIGINS.
		CheckOrigin: func(r *http.Request) bool {
			origin := r.Header.Get("Origin")
			if origin == "" {
				return true // No Origin header - same-origin or non-browser client.
			}
			parsed, err := url.Parse(origin)
			if err != nil {
				return false
			}
			hostname := parsed.Hostname()
			// A development build also accepts the UI dev server on another
			// local port. Release builds don't: any local web page could
			// otherwise open a shell in a pod.
			if auth.DevMode() && (hostname == "localhost" || hostname == "127.0.0.1" || hostname == "::1") {
				return true
			}
			// Allow if the origin host matches the request Host (same-origin).
			// Compare the full host:port to reject co-tenants on the same
			// hostname but different ports.
			originHost := parsed.Host // includes port if present
			if originHost == r.Host {
				return true
			}
			// Another port on the same host is another origin, and doesn't
			// match. Browsers leave out a default port (80, 443), and so does
			// the Host header, so those match above.

			// The origins in KUBEGLASS_CORS_ALLOWED_ORIGINS.
			if allowed := corsAllowedOrigins(); len(allowed) > 0 {
				for _, a := range allowed {
					if a == "*" {
						// SECURITY: Wildcard origins are never acceptable for
						// WebSocket upgrades - unlike HTTP CORS, WebSocket has
						// no preflight, so a wildcard allows any site to open
						// a WS connection with the user's credentials.
						log.Error().Str("origin", origin).Msg("SECURITY: Rejecting WebSocket upgrade - wildcard (*) in KUBEGLASS_CORS_ALLOWED_ORIGINS is not allowed for WebSocket connections. Pin origins to actual domains.")
						return false
					}
					if strings.EqualFold(a, origin) {
						return true
					}
				}
				return false
			}
			// Default: reject unknown origins in production.
			return false
		},

		// EnableCompression enables per-message deflate compression (RFC 7692).
		// This significantly reduces bandwidth for JSON-heavy watch events.
		EnableCompression: true,
	}
}

// Keepalive / timeout / rate-limit constants.

const (
	// upgraderReadBufferSize is the read buffer size for the WebSocket upgrader.
	// 4 KB is appropriate for JSON control messages; gorilla/websocket allocates
	// larger buffers on demand for oversized frames.
	upgraderReadBufferSize = 4096

	// upgraderWriteBufferSize is the write buffer size for the WebSocket upgrader.
	upgraderWriteBufferSize = 4096

	// handshakeTimeout is the maximum time allowed for the WebSocket handshake.
	// Prevents slowloris-style attacks on the upgrade endpoint.
	handshakeTimeout = 10 * time.Second

	// localShellReadBufSize is the buffer size for reading PTY output in local
	// shell sessions.
	localShellReadBufSize = 4096

	// maxTerminalDimension is the maximum allowed value for terminal columns or rows.
	// Prevents pathologically large resize requests from consuming excessive resources.
	maxTerminalDimension = 500

	// pingInterval is how often the server sends a WebSocket ping frame.
	// Keeps connections alive through proxies/LBs (typical idle timeout: 60-120s).
	pingInterval = 30 * time.Second

	// pongTimeout is how long we wait for a pong response after sending a ping.
	// If the client doesn't respond, the connection is considered dead.
	// Set to 30s (up from 10s) to tolerate browser tab throttling and
	// mobile network latency. Total read deadline = pingInterval + pongTimeout = 60s.
	pongTimeout = 30 * time.Second

	// writeWaitTimeout is the maximum time allowed for a write operation.
	writeWaitTimeout = 10 * time.Second

	// maxMessageSize is the maximum allowed size for a single incoming WebSocket
	// message (1 MB). This prevents a malicious or misbehaving client from
	// sending excessively large frames that exhaust server memory. Applied via
	// conn.SetReadLimit after every WebSocket upgrade.
	maxMessageSize = 1 << 20 // 1 MB

	// rateLimitPerSecond is the per-connection incoming message rate limit.
	// This prevents a misbehaving client from overwhelming the server.
	rateLimitPerSecond = 100

	// rateLimitBurst is the burst capacity for the per-connection rate limiter.
	rateLimitBurst = 200
)

// Handlers - the public HTTP handler constructors.

// Handlers bundles all WebSocket handler functions with their shared dependencies.
//
// server.go makes one with NewHandlers and routes to it:
//
//	wsRouter.HandleFunc("GET /ws/exec", s.wsHandlers.HandleExec)
//	wsRouter.HandleFunc("GET /ws/logs", s.wsHandlers.HandleLogs)
//	wsRouter.HandleFunc("GET /ws/watch", s.wsHandlers.HandleWatch)
//	wsRouter.HandleFunc("GET /ws/local-shell", s.wsHandlers.HandleLocalShell)
type Handlers struct {
	// mu protects clientset, restConfig, and dynamicClient from concurrent
	// read/write races during context switches (UpdateClients).
	mu sync.RWMutex

	// localShell, localShellOff, localShellListen and tmux are set once
	// at startup (ConfigureLocalShell).
	localShell       bool
	localShellOff    string
	localShellListen string
	tmux             bool

	// hub manages all active WebSocket connections.
	hub *Hub

	// clientset gives typed Kubernetes API access (pods, logs, exec).
	clientset kubernetes.Interface

	// streamClientset is a separate clientset with no timeout for long-running
	// streaming operations (log streaming). Regular clientset keeps its 30s timeout.
	streamClientset kubernetes.Interface

	// restConfig is needed for building SPDY executors (exec, attach).
	restConfig *rest.Config

	// dynamicClient gives unstructured access for resource watching.
	dynamicClient dynamic.Interface

	// kubeManager gives access to the cluster registry for multi-cluster
	// terminal sessions. Used to look up ClusterClient instances when a specific
	// cluster is requested via the `cluster` query parameter.
	kubeManager *k8s.KubeManager

	// terminalManager manages terminal session lifecycles and enforces limits.
	terminalManager *TerminalSessionManager

	// logger is scoped to the handler component.
	logger zerolog.Logger

	// stopCh is closed when the server shuts down, allowing sessions to
	// be notified of graceful shutdown.
	stopCh <-chan struct{}

	// nodeShells keeps the node shell pods this server made, and is told
	// when a terminal on one opens and closes; nodeShellsOn is set when
	// node shells are on, and nodeShellNamespace is where their pods are
	// (SetNodeShells). nodeShells may be nil.
	nodeShells         *nodeshell.Tracker
	nodeShellsOn       bool
	nodeShellNamespace string
}

// SetStopCh updates the stop channel for server shutdown notification.
func (h *Handlers) SetStopCh(ch <-chan struct{}) {
	h.stopCh = ch
}

// SetNodeShells tells t when a terminal on one of the node shell pods it
// keeps opens and closes, so it deletes the pod once none is open; on says
// whether node shells are on, without which a terminal on such a pod runs
// the command the browser names, or the container's shell; namespace is
// where the pods are ("" for config.DefaultNodeShellNamespace). Set it
// before serving.
func (h *Handlers) SetNodeShells(t *nodeshell.Tracker, on bool, namespace string) {
	h.nodeShells, h.nodeShellsOn, h.nodeShellNamespace = t, on, namespace
}

// isNodeShellPod reports whether the pod named so in namespace is a node
// shell pod: in the node shell namespace, with the name node shell pods
// have.
func (h *Handlers) isNodeShellPod(namespace, pod string) bool {
	ns := h.nodeShellNamespace
	if ns == "" {
		ns = config.DefaultNodeShellNamespace
	}
	return namespace == ns && strings.HasPrefix(pod, nodeshell.PodPrefix)
}

// sessionContext returns a context that is canceled when the server shuts down.
// WebSocket sessions use context.Background() instead of r.Context() because the
// HTTP handler returns immediately after launching the session goroutine. This
// helper integrates session lifetime with the server shutdown signal.
//
// A single goroutine monitors h.stopCh and cancels the context on shutdown.
// The goroutine exits when either the stop channel or the context is done.
// The returned cancel func MUST be called by the caller to release resources.
func (h *Handlers) sessionContext() (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.Background())
	if h.stopCh != nil {
		util.SafeGo(func() {
			select {
			case <-h.stopCh:
				cancel()
			case <-ctx.Done():
			}
		})
	}
	return ctx, cancel
}

// NewHandlers constructs a Handlers instance with the given dependencies.
func NewHandlers(
	hub *Hub,
	clientset kubernetes.Interface,
	streamClientset kubernetes.Interface,
	restConfig *rest.Config,
	dynamicClient dynamic.Interface,
	kubeManager *k8s.KubeManager,
) *Handlers {
	maxTerminals := 10
	if v := os.Getenv("KUBEGLASS_MAX_TERMINALS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			maxTerminals = n
		}
	}

	maxGlobalTerminals := 100
	if v := os.Getenv("KUBEGLASS_MAX_GLOBAL_TERMINALS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			maxGlobalTerminals = n
		}
	}

	handlers := &Handlers{
		hub:             hub,
		clientset:       clientset,
		streamClientset: streamClientset,
		restConfig:      restConfig,
		dynamicClient:   dynamicClient,
		kubeManager:     kubeManager,
		terminalManager: NewTerminalSessionManager(hub, maxTerminals, maxGlobalTerminals),
		logger:          log.With().Str("component", "ws-handler").Logger(),
	}

	return handlers
}

// requestClients returns the Kubernetes clients for a request: the
// session's cluster, or the one the request names, acting as the signed-in
// user (set by the API clients middleware). Without the middleware (tests)
// it uses the handlers' clients.
func (h *Handlers) requestClients(ctx context.Context) *k8s.Clients {
	if c := k8s.ClientsFrom(ctx); c != nil {
		return c
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	return &k8s.Clients{Clientset: h.clientset, Dynamic: h.dynamicClient, Stream: h.streamClientset, Config: h.restConfig}
}

// UpdateClients swaps the Kubernetes clients used by the WebSocket handlers.
// This MUST be called after a context switch so that new terminal sessions,
// log streams, and resource watchers use the new cluster's clients.
//
// Existing connections stay open: terminal sessions keep the restConfig they
// were created with, and only resource watchers and log streams need to
// reconnect.
func (h *Handlers) UpdateClients(
	clientset kubernetes.Interface,
	streamClientset kubernetes.Interface,
	restConfig *rest.Config,
	dynamicClient dynamic.Interface,
) {
	h.mu.Lock()
	h.clientset = clientset
	h.streamClientset = streamClientset
	h.restConfig = restConfig
	h.dynamicClient = dynamicClient
	h.mu.Unlock()

	h.logger.Info().Msg("WebSocket handler clients updated for context switch - existing terminal sessions preserved")
}

// Auth extraction - pull authenticated user info from the request context.
//
// The auth middleware (registered on the /ws routes in server.go) runs before
// the WebSocket upgrade. It validates the token/certificate and places user
// information on the request context. We extract it here for audit logging.

// extractAuthUser pulls the username from the request context. Returns "anonymous"
// if no auth info is available (e.g., auth is disabled in development).
func extractAuthUser(r *http.Request) string {
	// Use the typed context key from the middleware package so that we
	// correctly retrieve the value that AuthMiddleware stored.
	if user := middleware.GetUserID(r.Context()); user != "" {
		return user
	}
	return "anonymous"
}

// Ping/Pong keepalive.
//
// WebSocket connections through load balancers and reverse proxies may be
// closed if no data flows for a period (typically 60-120 seconds). Ping/pong
// frames keep the connection alive.
//
// Additionally, if we don't receive a pong within pongTimeout, the heartbeat
// reaper in Hub will close the connection (dead connection detection).

// suppressCloseLog sets a custom close handler on the WebSocket connection
// that returns a non-nil error. This prevents gorilla/websocket's
// advanceFrame() from reaching the log.Println("discarding reader close
// error") code path when the underlying connection has an I/O error at the
// time a close frame is processed.
//
// Call this immediately after upgrade, BEFORE any goroutine starts reading
// from the connection, to avoid a race with waitForClose's ReadMessage loop.
func suppressCloseLog(conn *websocket.Conn) {
	conn.SetCloseHandler(func(code int, text string) error {
		message := websocket.FormatCloseMessage(code, "")
		_ = conn.WriteControl(websocket.CloseMessage, message, time.Now().Add(time.Second))
		return &websocket.CloseError{Code: code, Text: text}
	})
}

// runPingPong sends periodic ping frames and handles pong responses.
func (h *Handlers) runPingPong(conn *websocket.Conn, sessionID string, done <-chan struct{}) {
	// Set the pong handler. When the client responds to our ping, the
	// Connection.RecordPong() updates the lastPong timestamp, which the
	// Hub's heartbeat reaper checks.
	conn.SetPongHandler(func(appData string) error {
		// Update the connection's pong timestamp (via the Hub lookup).
		if c := h.hub.GetConnection(sessionID); c != nil {
			c.RecordPong()
		}
		// Extend the read deadline to allow the next ping/pong cycle.
		return conn.SetReadDeadline(time.Now().Add(pingInterval + pongTimeout))
	})

	if err := conn.SetReadDeadline(time.Now().Add(pingInterval + pongTimeout)); err != nil {
		h.logger.Warn().Err(err).Str("session_id", sessionID).Msg("Failed to set initial read deadline")
	}

	ticker := time.NewTicker(pingInterval)
	defer ticker.Stop()

	for {
		select {
		case <-done:
			// Parent goroutine is shutting down - exit immediately.
			return
		case <-ticker.C:
			// Use WriteControl instead of WriteMessage for ping frames.
			// WriteControl is documented as safe for concurrent use with all other
			// methods (gorilla/websocket). WriteMessage is NOT safe for concurrent
			// writes, and other goroutines (terminal output, log
			// streaming) may be writing data frames simultaneously. Using
			// WriteMessage here was a data race.
			if err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeWaitTimeout)); err != nil {
				h.logger.Debug().Str("session_id", sessionID).Msg("Ping failed - closing connection")
				return
			}
		}
	}
}

// waitForClose - blocks until the client disconnects.

// waitForClose blocks until either the WebSocket client disconnects or the
// done channel is closed. This is used by handlers that start background
// goroutines and need to wait for the session to end.
//
// When the WebSocket connection closes (client disconnect, network failure),
// this function returns immediately so the caller's deferred Stop() call can
// cancel the subsystem's context and clean up goroutines. Without this,
// a broken WebSocket would leave streaming goroutines running indefinitely
// because doneCh only closes after Stop() is called.
func (h *Handlers) waitForClose(conn *websocket.Conn, done <-chan struct{}) {
	// Read messages until the connection closes. When the WebSocket is
	// closed (client disconnect, network failure), closeCh is signaled
	// so we can trigger cleanup even if the subsystem hasn't stopped yet.
	closeCh := make(chan struct{})
	util.SafeGo(func() {
		defer close(closeCh)
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	})

	// Block until the sub-system finishes OR the WebSocket connection drops.
	// When the connection drops first, the deferred Stop() in the caller
	// will cancel the subsystem's context and wait for goroutines to exit.
	select {
	case <-done:
	case <-closeCh:
	}
}

// Helpers.

// refuseRegistration closes a connection the hub refused (Register's
// err). One whose sign-in session has just ended closes as
// Hub.CloseSignIn closed the session's others, so the page says why; any
// other is told there are too many connections. what names the
// connection in the log.
func (h *Handlers) refuseRegistration(c *Connection, err error, what string) {
	var ended *SignInEndedError
	if errors.As(err, &ended) {
		h.logger.Info().Str("reason", ended.Reason).Msgf("Refused a %s whose sign-in session has ended", what)
		c.CloseWith(middleware.WSCloseSignInRequired, ended.Reason)
		return
	}
	h.logger.Error().Err(err).Msgf("Failed to register %s - max connections reached", what)
	sendWSError(c.Conn, "Too many active connections")
}

// clientsContext is the kubeconfig context c are for: theirs, or the
// current one for clients of the default cluster put together without
// one (tests).
func clientsContext(h *Handlers, c *k8s.Clients) string {
	if c.Context != "" || h.kubeManager == nil {
		return c.Context
	}
	return h.kubeManager.CurrentContext()
}

// register adds c to the hub, or closes it as refuseRegistration does
// when the hub refuses it, and reports whether it was added. One whose
// clients were retired since its request took them (the kubeconfig
// changed meanwhile; Hub.CloseRetired came too early for it) is closed as
// CloseRetired closes the others: a shell only when its context was
// removed.
func (h *Handlers) register(c *Connection, what string) bool {
	if err := h.hub.Register(c); err != nil {
		h.refuseRegistration(c, err, what)
		return false
	}
	if h.kubeManager == nil {
		return true
	}
	if r, ok := h.kubeManager.WasRetired(c.Clients); ok && (r.Removed || !c.Shell) {
		h.logger.Info().Str("context", r.Context).Msgf("Closed a %s whose clients were retired as it opened", what)
		code, reason := RetiredClose(r)
		c.CloseWith(code, reason)
		h.hub.Unregister(c.ID)
		return false
	}
	return true
}

// sendWSError sends a WebSocket close message with an error reason.
// Used when we need to reject a connection after the upgrade has already occurred.
func sendWSError(conn *websocket.Conn, reason string) {
	closeMsg := websocket.FormatCloseMessage(websocket.CloseInternalServerErr, reason)
	_ = conn.WriteMessage(websocket.CloseMessage, closeMsg)
	_ = conn.Close()
}
