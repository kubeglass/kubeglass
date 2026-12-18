// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/session"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Prometheus metrics - registered once, updated by the Hub on every operation.
//
// These metrics are registered in the default Prometheus registry and scraped
// at /metrics.

var (
	// promActiveConns tracks the current number of open WebSocket connections.
	// This is a gauge because the value can go up and down.
	promActiveConns = prometheus.NewGauge(prometheus.GaugeOpts{
		Namespace: "kubeglass",
		Subsystem: "ws",
		Name:      "active_connections",
		Help:      "Number of currently active WebSocket connections.",
	})

	// promTotalConns counts the cumulative connections accepted over the process lifetime.
	promTotalConns = prometheus.NewCounter(prometheus.CounterOpts{
		Namespace: "kubeglass",
		Subsystem: "ws",
		Name:      "connections_total",
		Help:      "Total number of WebSocket connections accepted since startup.",
	})

	// promMessagesReceived counts all messages received from clients.
	promMessagesReceived = prometheus.NewCounter(prometheus.CounterOpts{
		Namespace: "kubeglass",
		Subsystem: "ws",
		Name:      "messages_received_total",
		Help:      "Total number of WebSocket messages received from clients.",
	})
)

// RegisterWSMetrics registers all WebSocket metrics with the default Prometheus
// registry, once, during server setup, before the HTTP server begins accepting
// connections. This mirrors metrics.RegisterMetrics() for the core application
// metrics.
func RegisterWSMetrics() {
	registerWSMetricsOnce.Do(func() {
		prometheus.MustRegister(
			promActiveConns,
			promTotalConns,
			promMessagesReceived,
		)
	})
}

// registerWSMetricsOnce lets a test process build more than one server.
var registerWSMetricsOnce sync.Once

// Message types - the protocol spoken over the WebSocket.
//
// Every text WebSocket frame carries a JSON-encoded Message. The Type field
// is the discriminator that tells the frontend how to interpret the Payload.
// A shell's output goes as binary frames of the bytes as they are
// (TerminalSession.Write), so a UTF-8 character split between two reads
// arrives whole.

const (
	// MessageTypeTerminalInput is sent FROM the browser to the backend.
	// Payload contains raw bytes the user typed into the xterm.js terminal.
	MessageTypeTerminalInput = "terminal_input"

	// MessageTypeTerminalResize is sent FROM the browser when the user
	// resizes the terminal pane. Payload is a JSON object: {"cols":80,"rows":24}.
	MessageTypeTerminalResize = "terminal_resize"

	// MessageTypeLogStream carries a single log line (or structured log object)
	// from a container to the browser.
	MessageTypeLogStream = "log_stream"

	// MessageTypeResourceWatch carries a Kubernetes watch event
	// (ADDED / MODIFIED / DELETED) for a watched resource.
	MessageTypeResourceWatch = "resource_watch"

	// MessageTypeError is a generic error message sent to the browser when
	// something goes wrong on the backend (e.g., pod not found, permission denied).
	MessageTypeError = "error"

	// MessageTypeTerminalIdleWarning is sent FROM the backend to the browser
	// when a terminal session is approaching its idle timeout threshold.
	MessageTypeTerminalIdleWarning = "terminal_idle_warning"

	// MessageTypeTerminalMeta is sent FROM the backend once a terminal's
	// container and shell are chosen: {"shell":"/bin/sh","container":"app"}.
	MessageTypeTerminalMeta = "terminal_meta"

	// MessageTypeTerminalClose is sent FROM the browser when the user closes
	// a terminal tab, as opposed to the page going away: a local shell in
	// tmux ends then instead of waiting to be attached again.
	MessageTypeTerminalClose = "terminal_close"

	// MessageTypeTerminalExit tells the browser the shell ran and exited
	// with a code other than 0 (payload {"code": n}), just before the socket
	// closes as a normal end.
	MessageTypeTerminalExit = "terminal_exit"

	// MessageTypePing is used for application-level ping (distinct from WebSocket
	// protocol-level ping/pong). This is sent by the server and the client must
	// respond with MessageTypePong to prove liveness.
	MessageTypePing = "ping"

	// MessageTypePong is the client's response to a MessageTypePing.
	MessageTypePong = "pong"
)

// Message - the envelope for all WebSocket communication.

// Message is the canonical envelope for every TEXT WebSocket frame in KubeGlass.
//
// We use a flat JSON structure with a discriminator field (Type)
// for simplicity and debuggability - browser DevTools can inspect JSON frames
// directly.
type Message struct {
	// Type identifies the kind of message. Must be one of the MessageType* constants.
	Type string `json:"type"`

	// SessionID identifies the logical session this message belongs to.
	// For terminal sessions this is the terminal session ID; for log streams
	// it identifies the specific log subscription.
	SessionID string `json:"sessionID"`

	// Channel names the stream a message belongs to: "terminal:<id>",
	// "logs:<id>" or "watch:<id>".
	Channel string `json:"channel"`

	// Payload carries the actual data.
	Payload json.RawMessage `json:"payload"`

	// Timestamp is the server-side time when the message was created.
	// The frontend may use this for ordering or latency measurement.
	Timestamp time.Time `json:"timestamp"`
}

// Connection - a thin wrapper around a gorilla/websocket.Conn.

// Connection wraps a raw WebSocket connection with metadata that the Hub needs
// to manage its lifecycle.
type Connection struct {
	// ID is a unique identifier for this connection (typically an UUID).
	ID string

	// UserID identifies the authenticated user that owns this connection.
	// Used for per-user connection limiting.
	UserID string

	// SignIn names the sign-in session the connection was opened with
	// (middleware.SignInSession), so it closes when that session ends
	// (Hub.CloseSignIn). Empty without one.
	SignIn string

	// Workspace is the browser session the connection was opened in
	// (session.GetSessionFromContext), which keeps the tab's cluster and
	// namespace while it is used: typing into the connection is use too
	// (Hub.Used). Nil without one.
	Workspace *session.Session

	// Clients is the BaseID of the Kubernetes clients the connection
	// uses (k8s.Clients.BaseID), so it closes when they are retired
	// (Hub.CloseRetired); 0 for one that uses none.
	Clients uint64

	// Shell is set for a shell's connection, which a change of its
	// context's kubeconfig entry leaves open (Hub.CloseRetired).
	Shell bool

	// Context is the kubeconfig context of those clients: a removal of
	// it ends the connection also when it was kept on clients since
	// retired for a changed entry. "" for one that uses none.
	Context string

	// Conn is the underlying gorilla/websocket connection.
	Conn *websocket.Conn

	// Channels is the set of channel IDs this connection is subscribed to.
	// Protected by channelsMu for concurrent subscribe/unsubscribe.
	Channels   map[string]bool
	channelsMu sync.RWMutex

	// lastPong records the time of the last pong received from this client.
	// Used by the heartbeat reaper to detect dead connections.
	lastPong int64 // Unix nanoseconds, updated atomically.

	// closed is set to 1 (atomically) when the connection has been cleaned up.
	// This prevents double-close races.
	closed int32

	// lastTouch is when Hub.Used last told the sign-in session of input on
	// this connection (Unix nanoseconds, atomic).
	lastTouch int64

	// connectedAt records when this connection was established (for lifetime metrics).
	connectedAt time.Time

	// logger is scoped to this connection for structured log correlation.
	logger zerolog.Logger
}

// NewConnection wraps a websocket.Conn for the hub.
func NewConnection(id string, conn *websocket.Conn) *Connection {
	return &Connection{
		ID:          id,
		Conn:        conn,
		Channels:    make(map[string]bool),
		lastPong:    time.Now().UnixNano(),
		connectedAt: time.Now(),
		logger:      log.With().Str("component", "ws").Str("conn_id", id).Logger(),
	}
}

// SubscribeChannel registers this connection to receive messages on the given channel.
func (c *Connection) SubscribeChannel(channel string) {
	c.channelsMu.Lock()
	defer c.channelsMu.Unlock()
	c.Channels[channel] = true
	c.logger.Debug().Str("channel", channel).Msg("Subscribed to channel")
}

// IsSubscribed checks whether this connection is listening on the given channel.
func (c *Connection) IsSubscribed(channel string) bool {
	c.channelsMu.RLock()
	defer c.channelsMu.RUnlock()
	return c.Channels[channel]
}

// RecordPong updates the last-pong timestamp. Called by the pong handler.
func (c *Connection) RecordPong() {
	atomic.StoreInt64(&c.lastPong, time.Now().UnixNano())
}

// LastPong returns the time of the last pong received.
func (c *Connection) LastPong() time.Time {
	return time.Unix(0, atomic.LoadInt64(&c.lastPong))
}

// Close cleanly shuts down the connection. It is idempotent - calling it
// multiple times is safe.
func (c *Connection) Close() {
	c.CloseWith(websocket.CloseGoingAway, "server shutting down")
}

// CloseWith shuts down the connection as Close does, with code and reason
// in the close frame, which the page reads in its close event. Only the
// first Close or CloseWith sends one.
func (c *Connection) CloseWith(code int, reason string) {
	// Atomic compare-and-swap ensures we only close once.
	if !atomic.CompareAndSwapInt32(&c.closed, 0, 1) {
		return
	}

	// Send a WebSocket close frame before closing the TCP connection.
	// This allows the client to distinguish a clean shutdown from a network error.
	closeMsg := websocket.FormatCloseMessage(code, reason)
	deadline := time.Now().Add(closeFrameWriteTimeout)
	_ = c.Conn.WriteControl(websocket.CloseMessage, closeMsg, deadline)

	// Close the underlying WebSocket - this will unblock any pending reads.
	if err := c.Conn.Close(); err != nil {
		c.logger.Warn().Err(err).Msg("Error closing WebSocket connection")
	}

	// Record connection lifetime for metrics.
	lifetime := time.Since(c.connectedAt)
	c.logger.Info().Dur("lifetime", lifetime).Msg("Connection closed")
}

// IsClosed reports whether this connection has been shut down.
func (c *Connection) IsClosed() bool {
	return atomic.LoadInt32(&c.closed) == 1
}

// HubMetrics - counters exposed for Prometheus or internal dashboards.

// HubMetrics tracks operational counters for the Hub.
// All fields are updated atomically and are safe for concurrent access.
type HubMetrics struct {
	// ActiveConnections is the current number of open WebSocket connections.
	ActiveConnections int64

	// TotalConnections is the cumulative number of connections accepted since
	// the Hub was created (useful for rate-of-new-connections alerting).
	TotalConnections int64

	// MessagesReceived is the total number of messages received from clients.
	MessagesReceived int64
}

// Hub - the central WebSocket connection manager.

// Hub manages all active WebSocket connections for the KubeGlass instance.
//
// │                     Hub                              │
// │                                                      │
// │  connections map[string]*Connection  (mutex-guarded) │
// │                                                      │
// │  Register(conn)  -> add to map                        │
// │  Unregister(id)  -> remove + close                    │
const (
	// defaultMaxWSConnections is the default maximum number of concurrent WebSocket
	// connections the Hub will accept. Override via KUBEGLASS_MAX_WS_CONNECTIONS env var.
	defaultMaxWSConnections = 512

	// defaultMaxWSConnectionsPerUser limits how many concurrent WebSocket connections
	// a single user can hold. Override via KUBEGLASS_MAX_WS_CONNECTIONS_PER_USER env var.
	// The UI opens a socket for each list it keeps live, so one application's page
	// holds a dozen (eleven watches and its logs) and a user may have a few tabs open.
	defaultMaxWSConnectionsPerUser = 64

	// heartbeatCheckInterval is how often the hub checks for dead connections.
	heartbeatCheckInterval = 15 * time.Second

	// heartbeatDeadline is the maximum time since the last pong before a
	// connection is considered dead. Set to pingInterval (30s) + a 15s grace period.
	heartbeatDeadline = 45 * time.Second

	// closeFrameWriteTimeout is the deadline for writing a WebSocket close frame
	// during connection or hub shutdown.
	closeFrameWriteTimeout = 2 * time.Second

	// drainPollInterval is how often the drain loop checks whether all connections
	// have been closed.
	drainPollInterval = 100 * time.Millisecond

	// drainFlushTimeout is the maximum time Drain() waits for in-flight
	// writes to complete before forcefully closing connections. This provides
	// a hard upper bound independent of the caller-provided context deadline,
	// ensuring shutdown does not hang indefinitely.
	drainFlushTimeout = 5 * time.Second
)

// Hub is the central WebSocket connection manager. It tracks all active
// connections, handles registration/unregistration, broadcasts messages,
// runs heartbeat checks, and coordinates graceful shutdown.
type Hub struct {
	// mu protects the connections map.
	mu sync.RWMutex

	// connections maps session IDs to their Connection objects.
	// A session ID is unique per WebSocket upgrade (one browser tab = one session).
	connections map[string]*Connection

	// maxConnections is the maximum number of concurrent WebSocket connections.
	// New connections are rejected with an error when this limit is reached.
	// Configured via KUBEGLASS_MAX_WS_CONNECTIONS env var (default: 512).
	maxConnections int

	// maxConnectionsPerUser limits concurrent WebSocket connections per
	// authenticated user. Prevents a single user from exhausting the global
	// pool. Configured via KUBEGLASS_MAX_WS_CONNECTIONS_PER_USER (default: 64).
	maxConnectionsPerUser int

	// metrics stores operational counters (atomic, no lock needed).
	metrics HubMetrics

	// heartbeatCancel stops the heartbeat reaper goroutine on shutdown.
	heartbeatCancel context.CancelFunc

	// drainDone is closed when Drain() has completed. Prevents double-drain.
	drainDone chan struct{}
	drainOnce sync.Once

	// draining is set to true when Drain() has been called. Register() checks
	// this flag and rejects new connections during graceful shutdown.
	draining bool

	// logger is scoped to the hub component.
	logger zerolog.Logger

	// touch is told, by name, of the sign-in session of a connection
	// someone types into (Used, OnUse).
	touch atomic.Pointer[func(session string)]

	// endedSignIns names the sign-in sessions CloseSignIn closed lately,
	// with its reason, so a connection whose request was signed in just
	// before the session ended is refused at Register. Guarded by mu.
	endedSignIns map[string]endedSignIn
	// pruneEndedAt is when CloseSignIn next drops what endedSignIns no
	// longer needs: once per endedSignInTTL, as a sweep of many sessions
	// calls it once each. Guarded by mu.
	pruneEndedAt time.Time
}

// endedSignIn is a sign-in session that ended, as CloseSignIn heard of it.
type endedSignIn struct {
	reason string
	at     time.Time
}

// endedSignInTTL is how long CloseSignIn's sessions are refused at
// Register: longer than a WebSocket takes from its signed-in request to
// Register. Later, the request itself is refused, as the session is gone.
const endedSignInTTL = time.Minute

// SignInEndedError is Register's error for a connection opened with a
// sign-in session that has just ended (Hub.CloseSignIn). The caller
// closes it with middleware.WSCloseSignInRequired and Reason, as
// CloseSignIn closed the session's others.
type SignInEndedError struct {
	Reason string
}

func (e *SignInEndedError) Error() string {
	return "the connection's sign-in session has ended (" + e.Reason + ")"
}

// touchEvery is how often input on one connection counts as use of its
// sign-in session (Hub.Used): sessions end after hours idle, and a key
// press needn't take the session's lock each time.
const touchEvery = 30 * time.Second

// NewHub starts the connection hub and its background heartbeat reaper; the
// background heartbeat reaper goroutine.
//
// The parent context controls the lifetime of the heartbeat goroutine. When
// the parent context is canceled (e.g. during server shutdown), the heartbeat
// reaper exits cleanly.
//
// The heartbeat goroutine runs every 15 seconds and closes connections that
// haven't responded to a ping within the pong timeout window.
func NewHub(parent context.Context) *Hub {
	ctx, cancel := context.WithCancel(parent)

	// Read max connections from environment variable.
	// Note: This reads directly from os.Getenv rather than the config system
	// because the Hub is constructed before config is fully wired into the
	// WebSocket layer. The config package does not currently expose a
	// max_ws_connections field. If this value is added to AppConfig in the
	// future, this env-var fallback should be removed.
	maxConns := defaultMaxWSConnections
	if v := os.Getenv("KUBEGLASS_MAX_WS_CONNECTIONS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			maxConns = n
		}
	}

	maxPerUser := defaultMaxWSConnectionsPerUser
	if v := os.Getenv("KUBEGLASS_MAX_WS_CONNECTIONS_PER_USER"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			maxPerUser = n
		}
	}

	h := &Hub{
		connections:           make(map[string]*Connection),
		endedSignIns:          make(map[string]endedSignIn),
		maxConnections:        maxConns,
		maxConnectionsPerUser: maxPerUser,
		heartbeatCancel:       cancel,
		drainDone:             make(chan struct{}),
		logger:                log.With().Str("component", "ws-hub").Logger(),
	}

	h.logger.Info().
		Int("max_connections", maxConns).
		Int("max_per_user", maxPerUser).
		Msg("WebSocket hub created")

	// Start the heartbeat reaper in the background.
	util.SafeGoNamed("ws-heartbeat-loop", func() { h.heartbeatLoop(ctx) })

	return h
}

// heartbeatLoop runs in a background goroutine and periodically checks for
// dead connections (those that haven't responded to pings).
//
// A connection is considered dead if its lastPong timestamp is older than
// (now - heartbeatDeadline). Dead connections are unregistered and closed.
func (h *Hub) heartbeatLoop(ctx context.Context) {
	ticker := time.NewTicker(heartbeatCheckInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			h.reapDeadConnections(heartbeatDeadline)
		}
	}
}

// reapDeadConnections finds and removes connections that haven't responded
// to pings within the deadline. This runs under a write lock.
func (h *Hub) reapDeadConnections(deadline time.Duration) {
	now := time.Now()
	var dead []string

	// Phase 1: Identify dead connections under read lock (fast scan).
	h.mu.RLock()
	for id, conn := range h.connections {
		if now.Sub(conn.LastPong()) > deadline {
			dead = append(dead, id)
		}
	}
	h.mu.RUnlock()

	if len(dead) == 0 {
		return
	}

	// Phase 2: Remove dead connections under write lock.
	// Re-check LastPong under the write lock before removing. Between
	// releasing the read lock and acquiring the write lock, a connection
	// may have received a fresh pong (e.g. it just reconnected). Skipping
	// the re-check would erroneously reap a healthy connection.
	h.mu.Lock()
	for _, id := range dead {
		conn, ok := h.connections[id]
		if !ok {
			continue
		}
		// Re-verify staleness: if LastPong was updated since phase 1, skip.
		if now.Sub(conn.LastPong()) <= deadline {
			h.logger.Debug().Str("conn_id", id).
				Time("last_pong", conn.LastPong()).
				Msg("Connection received fresh pong between reap phases - skipping")
			continue
		}
		h.logger.Warn().Str("conn_id", id).
			Time("last_pong", conn.LastPong()).
			Msg("Reaping dead connection (heartbeat timeout)")
		conn.Close()
		delete(h.connections, id)
		atomic.AddInt64(&h.metrics.ActiveConnections, -1)
		promActiveConns.Dec()
	}
	h.mu.Unlock()
}

// Register adds a connection to the hub. If a connection with the same ID
// already exists, the old connection is closed first (last-writer-wins).
//
// Returns an error if the hub has reached its maxConnections limit.
//
// This is called immediately after a successful WebSocket upgrade, before
// starting the read/write pump goroutines.
func (h *Hub) Register(conn *Connection) error {
	h.mu.Lock()
	defer h.mu.Unlock()

	// Reject new connections during graceful shutdown.
	if h.draining {
		return fmt.Errorf("hub is draining - not accepting new connections")
	}

	// Signed in by a request that came just before its session ended.
	if ended, ok := h.endedSignIns[conn.SignIn]; ok && conn.SignIn != "" && time.Since(ended.at) < endedSignInTTL {
		return &SignInEndedError{Reason: ended.reason}
	}

	// If there's already a connection with this ID, close the old one.
	// This handles edge cases like a browser reconnecting after a network blip
	// while the server hasn't yet detected the stale connection.
	if existing, ok := h.connections[conn.ID]; ok {
		h.logger.Warn().
			Str("conn_id", conn.ID).
			Msg("Replacing existing connection with same ID")
		existing.Close()
		atomic.AddInt64(&h.metrics.ActiveConnections, -1)
		promActiveConns.Dec()
	} else {
		// Only enforce the limit when adding a genuinely new connection
		// (not replacing an existing one with the same ID).
		if h.maxConnections > 0 && len(h.connections) >= h.maxConnections {
			h.logger.Warn().
				Str("conn_id", conn.ID).
				Int("max", h.maxConnections).
				Int("current", len(h.connections)).
				Msg("Connection rejected - max WebSocket connections reached")
			return fmt.Errorf("maximum WebSocket connections (%d) reached", h.maxConnections)
		}

		// Per-user limit: prevent a single user from consuming the entire pool.
		if conn.UserID != "" && h.maxConnectionsPerUser > 0 {
			userCount := 0
			for _, existing := range h.connections {
				if existing.UserID == conn.UserID {
					userCount++
				}
			}
			if userCount >= h.maxConnectionsPerUser {
				h.logger.Warn().
					Str("conn_id", conn.ID).
					Str("user_id", conn.UserID).
					Int("max_per_user", h.maxConnectionsPerUser).
					Int("current_user_count", userCount).
					Msg("Connection rejected - per-user WebSocket connection limit reached")
				return fmt.Errorf("user %q has reached maximum WebSocket connections (%d)", conn.UserID, h.maxConnectionsPerUser)
			}
		}
	}

	h.connections[conn.ID] = conn
	atomic.AddInt64(&h.metrics.ActiveConnections, 1)
	atomic.AddInt64(&h.metrics.TotalConnections, 1)
	promActiveConns.Inc()
	promTotalConns.Inc()

	h.logger.Info().
		Str("conn_id", conn.ID).
		Int64("active", atomic.LoadInt64(&h.metrics.ActiveConnections)).
		Msg("Connection registered")

	return nil
}

// Unregister removes a connection from the hub and closes it.
// This is called when the client disconnects or on any fatal read/write error.
// It is idempotent - calling it for an already-removed connection is a no-op.
func (h *Hub) Unregister(connID string) {
	h.mu.Lock()
	defer h.mu.Unlock()

	conn, ok := h.connections[connID]
	if !ok {
		// Already unregistered - nothing to do.
		return
	}

	delete(h.connections, connID)
	conn.Close()

	// Guard against negative metric values by only decrementing if the
	// current value is positive. This protects against subtle bugs where
	// Unregister is called without a matching Register (e.g., failed upgrade).
	if cur := atomic.LoadInt64(&h.metrics.ActiveConnections); cur > 0 {
		atomic.AddInt64(&h.metrics.ActiveConnections, -1)
		promActiveConns.Dec()
	} else {
		h.logger.Warn().
			Str("conn_id", connID).
			Int64("current", cur).
			Msg("Skipped metrics decrement - active connections already at zero")
	}

	h.logger.Info().
		Str("conn_id", connID).
		Int64("active", atomic.LoadInt64(&h.metrics.ActiveConnections)).
		Msg("Connection unregistered")
}

// GetConnection retrieves a connection by its session ID.
// Returns nil if no connection with that ID exists.
func (h *Hub) GetConnection(connID string) *Connection {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.connections[connID]
}

// RecordMessageReceived increments the received message counter.
// Called by the read pump whenever a client sends a message.
func (h *Hub) RecordMessageReceived() {
	atomic.AddInt64(&h.metrics.MessagesReceived, 1)
	promMessagesReceived.Inc()
}

// Metrics returns a snapshot of the hub's operational counters.
// The returned struct is a copy - safe to read without synchronization.
func (h *Hub) Metrics() HubMetrics {
	return HubMetrics{
		ActiveConnections: atomic.LoadInt64(&h.metrics.ActiveConnections),
		TotalConnections:  atomic.LoadInt64(&h.metrics.TotalConnections),
		MessagesReceived:  atomic.LoadInt64(&h.metrics.MessagesReceived),
	}
}

// ConnectionCount returns the number of open WebSocket connections.
func (h *Hub) ConnectionCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.connections)
}

// ConnectionsByChannel returns all connections subscribed to the given channel.
// Useful for debugging or targeted operations.
func (h *Hub) ConnectionsByChannel(channel string) []*Connection {
	h.mu.RLock()
	defer h.mu.RUnlock()

	var result []*Connection
	for _, conn := range h.connections {
		if conn.IsSubscribed(channel) && !conn.IsClosed() {
			result = append(result, conn)
		}
	}
	return result
}

// Drain gracefully shuts down the hub:
//  1. Stops the heartbeat reaper.
//  2. Sends a WebSocket close frame to every connection.
//  3. Waits for connections to close (up to the context deadline).
//  4. Forcefully closes any remaining connections.
//
// This should be called during server shutdown. The context controls the
// maximum time to wait for graceful close - use context.WithTimeout.
func (h *Hub) Drain(ctx context.Context) {
	h.drainOnce.Do(func() {
		defer close(h.drainDone)

		h.logger.Info().Msg("Starting graceful WebSocket drain")

		// Mark the hub as draining so Register() rejects new connections.
		h.mu.Lock()
		h.draining = true
		h.mu.Unlock()

		// Stop the heartbeat reaper - we're shutting down.
		h.heartbeatCancel()

		// Phase 1: Send close frames to all connections. This notifies clients
		// that the server is going away so they can reconnect to another instance.
		h.mu.RLock()
		for _, conn := range h.connections {
			if conn.IsClosed() {
				continue
			}
			closeMsg := websocket.FormatCloseMessage(websocket.CloseGoingAway, "server shutting down")
			deadline := time.Now().Add(closeFrameWriteTimeout)
			_ = conn.Conn.WriteControl(websocket.CloseMessage, closeMsg, deadline)
		}
		h.mu.RUnlock()

		// Phase 2: Wait for connections to drain (clients sending close response),
		// context timeout, or the flush timeout - whichever comes first.
		flushDeadline := time.NewTimer(drainFlushTimeout)
		defer flushDeadline.Stop()

		ticker := time.NewTicker(drainPollInterval)
		defer ticker.Stop()

		for {
			select {
			case <-ctx.Done():
				// Caller's context expired - forcefully close remaining connections.
				h.logger.Warn().Msg("Drain timeout (context) - forcefully closing remaining connections")
				h.CloseAll()
				return
			case <-flushDeadline.C:
				// Hard flush timeout (5s) - forcefully close remaining connections.
				h.logger.Warn().
					Int("remaining", h.ConnectionCount()).
					Msg("Drain flush timeout (5s) - forcefully closing remaining connections")
				h.CloseAll()
				return
			case <-ticker.C:
				if h.ConnectionCount() == 0 {
					h.logger.Info().Msg("All connections drained")
					return
				}
			}
		}
	})
}

// CloseAll forcefully shuts down every connection managed by the hub.
// This is called during server shutdown to ensure all sessions are terminated
// cleanly (the client receives a WebSocket close frame rather than a TCP RST).
func (h *Hub) CloseAll() {
	h.mu.Lock()
	defer h.mu.Unlock()

	h.logger.Info().
		Int("count", len(h.connections)).
		Msg("Closing all connections (shutdown)")

	for id, conn := range h.connections {
		conn.Close()
		delete(h.connections, id)
	}

	activeCount := int64(0)
	atomic.StoreInt64(&h.metrics.ActiveConnections, activeCount)
	promActiveConns.Set(float64(activeCount))
}

// CloseSignIn closes every connection opened with the sign-in session
// named session (Connection.SignIn), which has ended, with code
// middleware.WSCloseSignInRequired and reason, so the page says why: a
// shell, a log stream or a watch doesn't go on as someone who signed out.
// Their handlers then end as for any closed connection, and one that
// registers within endedSignInTTL is refused (SignInEndedError). It
// returns how many it closed.
func (h *Hub) CloseSignIn(session, reason string) int {
	if session == "" {
		return 0
	}
	now := time.Now()
	h.mu.Lock()
	if !now.Before(h.pruneEndedAt) {
		for name, ended := range h.endedSignIns {
			if now.Sub(ended.at) >= endedSignInTTL {
				delete(h.endedSignIns, name)
			}
		}
		h.pruneEndedAt = now.Add(endedSignInTTL)
	}
	h.endedSignIns[session] = endedSignIn{reason: reason, at: now}
	var conns []*Connection
	for _, c := range h.connections {
		if c.SignIn == session {
			conns = append(conns, c)
		}
	}
	h.mu.Unlock()
	for _, c := range conns {
		c.CloseWith(middleware.WSCloseSignInRequired, reason)
	}
	if len(conns) > 0 {
		h.logger.Info().Int("count", len(conns)).Str("reason", reason).Msg("Closed the WebSockets of a sign-in session that ended")
	}
	return len(conns)
}

// CloseRetired closes the connections that use clients r, which
// KubeManager retired (Connection.Clients), with RetiredClose's code and
// reason. For a context removed from the kubeconfig that is every one on
// it (Connection.Context), whichever of its clients: none goes on with
// credentials removed from it. For an entry that changed it is
// watches and log streams, which open again on the new clients rather than
// stall on an old address; a shell stays, as a port forward does, since its
// process would go with it: its connection goes on, or ends by itself if
// the cluster moved. Their handlers then end as for any closed connection.
// It returns how many it closes, without waiting for them.
func (h *Hub) CloseRetired(r k8s.RetiredClients) int {
	byName := r.Removed && r.Context != ""
	if r.ID == 0 && !byName {
		return 0
	}
	code, reason := RetiredClose(r)
	h.mu.RLock()
	var conns []*Connection
	for _, c := range h.connections {
		ours := (r.ID != 0 && c.Clients == r.ID) || (byName && c.Context == r.Context)
		if ours && (r.Removed || !c.Shell) && !c.IsClosed() {
			conns = append(conns, c)
		}
	}
	h.mu.RUnlock()
	// Each on its own: a close frame to a peer that has gone waits for its
	// write deadline, and the kubeconfig's follower called this.
	for _, c := range conns {
		util.SafeGoNamed("ws-close-retired", func() { c.CloseWith(code, reason) })
	}
	if len(conns) > 0 {
		h.logger.Info().Int("count", len(conns)).Str("reason", reason).Msg("Closing the WebSockets of clients the kubeconfig no longer matches")
	}
	return len(conns)
}

// OnUse has fn told of input on a connection opened with a sign-in session
// (Used), by the session's name, at most every touchEvery per connection.
// fn must not block.
func (h *Hub) OnUse(fn func(session string)) {
	h.touch.Store(&fn)
}

// Used says the person typed into the connection with ID connID, a shell:
// its sign-in session (OnUse) and its browser session (Workspace) count
// that as use, at most every touchEvery, so a shell in a tab in the
// background doesn't end with them as idle while it is typed in. Log
// streams and watches don't call it; they only receive.
func (h *Hub) Used(connID string) {
	c := h.GetConnection(connID)
	if c == nil || (c.SignIn == "" && c.Workspace == nil) {
		return
	}
	now := time.Now().UnixNano()
	last := atomic.LoadInt64(&c.lastTouch)
	if now-last < int64(touchEvery) || !atomic.CompareAndSwapInt64(&c.lastTouch, last, now) {
		return
	}
	if c.Workspace != nil {
		c.Workspace.LastAccessedAt.Store(now)
	}
	if fn := h.touch.Load(); fn != nil && c.SignIn != "" {
		(*fn)(c.SignIn)
	}
}

// ActiveConnectionIDs returns a snapshot of all currently registered connection IDs.
// Useful for admin/debug endpoints.
func (h *Hub) ActiveConnectionIDs() []string {
	h.mu.RLock()
	defer h.mu.RUnlock()

	ids := make([]string, 0, len(h.connections))
	for id := range h.connections {
		ids = append(ids, id)
	}
	return ids
}
