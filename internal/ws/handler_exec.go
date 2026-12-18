// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Security model:
//   - HandleExec: access gated by Kubernetes RBAC - the API server enforces
//     authorization on the exec sub-resource. Blast radius is limited to the
//     target container's security context and namespace.
//   - HandleLocalShell: HIGHEST-PRIVILEGE operation - equivalent to SSH access
//     to the KubeGlass host. Auto-enabled when running outside a cluster in
//     development mode (localhost use). In production / in-cluster deployments,
//     requires explicit opt-in via KUBEGLASS_ENABLE_LOCAL_SHELL=true.
//     Logs a prominent startup warning and per-session audit entries with user
//     identity and remote address.
//   - Node shells: off unless KUBEGLASS_ENABLE_NODE_SHELL is true. The API
//     (internal/api, POST /api/v1/nodes/{node}/shell) starts a privileged
//     pod on the node for a user with create on nodes/proxy; HandleExec runs
//     nodeshell.Command in it, a shell in the node's namespaces, and tells
//     the nodeshell.Tracker when the terminal opens and closes, so the pod
//     goes once no terminal uses it.
package ws

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/creack/pty"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"golang.org/x/time/rate"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"sigs.k8s.io/yaml"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/nodeshell"
	"github.com/kubeglass/kubeglass/internal/session"
	"github.com/kubeglass/kubeglass/internal/util"
)

// HandleExec - interactive terminal sessions.

// HandleExec upgrades an HTTP request to a WebSocket connection and starts
// an interactive terminal session (exec into a pod).
//
// Query parameters:
//   - namespace (required): the pod's namespace.
//   - pod (required): the pod name.
//   - container (optional): the container name (defaults to first container).
//   - command (optional): the command to execute (defaults to shell auto-detection).
//   - cluster (optional): the kubeconfig context to exec in (defaults to the session's).
//     The clients middleware reads it, or the X-KubeGlass-Cluster header,
//     and refuses a request whose two name different clusters.
//
// Examples:
//
//	ws://localhost:8090/ws/exec?namespace=default&pod=nginx-abc123&container=nginx
func (h *Handlers) HandleExec(w http.ResponseWriter, r *http.Request) {
	// validate query parameters.
	namespace := r.URL.Query().Get("namespace")
	pod := r.URL.Query().Get("pod")
	container := r.URL.Query().Get("container")
	command := r.URL.Query().Get("command")
	// The cluster the request names, as the clients middleware read it.
	cluster := middleware.RequestedCluster(r)

	if namespace == "" || pod == "" {
		h.logger.Warn().
			Str("namespace", namespace).
			Str("pod", pod).
			Msg("Missing required query parameters for exec")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "query parameters 'namespace' and 'pod' are required"})
		return
	}

	// Validate Kubernetes names to prevent injection.
	// Note: container is optional (defaults to first container) and
	// validateK8sName tolerates empty values, so this is safe.
	for _, v := range []struct{ val, label string }{
		{namespace, "namespace"},
		{pod, "pod"},
		{container, "container"},
	} {
		if err := validateK8sName(v.val, v.label); err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
			return
		}
	}

	// Parse the command. If not provided, the terminal session will auto-detect
	// an available shell (bash -> sh -> ash fallback).
	//
	// LIMITATION: Commands are split on comma (",") which means command arguments
	// containing literal commas cannot be expressed via this query parameter.
	var cmd []string
	if command != "" {
		// Support comma-separated commands: "command=/bin/bash,-c,ls"
		cmd = strings.Split(command, ",")
	}
	// Empty cmd slice triggers shell auto-detection in TerminalSession.

	user := extractAuthUser(r)
	h.logger.Info().
		Str("namespace", namespace).
		Str("pod", pod).
		Str("container", container).
		Strs("command", cmd).
		Str("user", user).
		Str("cluster", cluster).
		Msg("Exec WebSocket upgrade requested")

	// The clients middleware's: for the session's cluster, or the one the
	// request names (terminals can target any cluster without switching
	// the session), which it refuses when it has none for them. It applies
	// Act As on the session's cluster only.
	kc := h.requestClients(r.Context())
	if cluster != "" && kc.Context != cluster {
		h.logger.Error().Str("cluster", cluster).Str("clients", kc.Context).Msg("The terminal's clients are for another cluster than it names")
		Refuse(w, r, middleware.WSCloseCode(http.StatusInternalServerError), fmt.Sprintf("internal_error: no clients for cluster %q", cluster))
		return
	}
	clientset := kc.Clientset
	execRestConfig := kc.Config

	// The cluster the shell runs on: the one named in the query, or the
	// session's.
	execContext := kc.Context
	if execContext == "" && h.kubeManager != nil {
		execContext = h.kubeManager.CurrentContext()
	}
	// A node shell pod's container is privileged and shares the node's
	// process namespace, so any shell in it reaches the node. A terminal on
	// one, whatever its command and whether node shells are on, takes what
	// a node shell takes, create on nodes/proxy for the pod's node, as the
	// API checks when it makes one; when the pod can't be read as the user
	// to learn its node, it is refused. With node shells on and no command
	// named, it is a shell on the node. Only someone who may exec into the
	// pod keeps it from going (nodeshell.Tracker).
	shellPod := nodeshell.Key{Cluster: execContext, Namespace: namespace, Name: pod}
	tracked := false
	if h.isNodeShellPod(namespace, pod) {
		node, err := nodeShellNode(r.Context(), clientset, shellPod)
		if err != nil {
			h.logger.Warn().Err(err).Str("user", extractAuthUser(r)).Str("pod", pod).Msg("Node shell pod refused: its node isn't known")
			Refuse(w, r, middleware.WSCloseCode(http.StatusForbidden), "node_shell_unread: "+err.Error())
			return
		}
		if !nodeshell.Allowed(r.Context(), clientset, nodeshell.OnNode(node)) {
			h.logger.Warn().Str("user", extractAuthUser(r)).Str("pod", pod).Str("node", node).Msg("Node shell pod refused: no create on nodes/proxy for the node")
			Refuse(w, r, middleware.WSCloseCode(http.StatusForbidden), "node_shell_forbidden: a shell on node "+node+" needs create on nodes/proxy for it")
			return
		}
		tracked = nodeshell.Allowed(r.Context(), clientset, nodeshell.Exec(namespace, pod))
		if h.nodeShellsOn && len(cmd) == 0 {
			cmd = slices.Clone(nodeshell.Command)
		}
	}

	// upgrade HTTP to WebSocket.
	conn, err := getUpgrader().Upgrade(w, r, nil)
	if err != nil {
		h.logger.Error().Err(err).Msg("Failed to upgrade HTTP to WebSocket for exec")
		return // Upgrade() already sends an HTTP error response.
	}
	conn.SetReadLimit(maxMessageSize)
	suppressCloseLog(conn)

	sessionID := uuid.New().String()

	// AUDIT: Log a formal audit event for every exec session. Pod exec is
	// a privileged operation that warrants an independent audit entry with
	// full context: user, target, command, and source IP.
	h.logger.Warn().
		Str("audit", "exec").
		Str("session_id", sessionID).
		Str("user", user).
		Str("namespace", namespace).
		Str("pod", pod).
		Str("container", container).
		Strs("command", cmd).
		Str("cluster", cluster).
		Str("remote_addr", r.RemoteAddr).
		Msg("Pod exec session started - privileged operation")

	// create and register the connection with the Hub.
	wsConn := NewConnection(sessionID, conn)
	wsConn.UserID = user
	wsConn.SignIn = middleware.SignInSession(r.Context())
	wsConn.Workspace = session.GetSessionFromContext(r.Context())
	wsConn.Clients, wsConn.Context = kc.BaseID(), execContext
	wsConn.Shell = true
	wsConn.SubscribeChannel("terminal:" + sessionID)
	if !h.register(wsConn, "connection") {
		return
	}

	// create the terminal session.

	session := NewTerminalSession(sessionID, conn, h.hub, TerminalSessionConfig{
		Context:       execContext,
		Namespace:     namespace,
		PodName:       pod,
		ContainerName: container,
		Command:       cmd,
		Env:           shellEnv(execContext),
	}, execRestConfig, user, "pod-exec")

	if err := h.terminalManager.Add(session); err != nil {
		h.logger.Error().Err(err).Msg("Failed to add terminal session - capacity exceeded")
		sendWSError(conn, "Too many active terminal sessions")
		h.hub.Unregister(sessionID)
		return
	}

	// start the session lifecycle in a goroutine.
	util.SafeGoNamed("exec-session:"+sessionID, func() {
		defer h.terminalManager.Remove(sessionID)
		defer h.hub.Unregister(sessionID)
		// A node shell pod goes a little after its last terminal closes.
		if tracked {
			defer h.nodeShells.Open(shellPod)()
		}

		// done is closed when this goroutine exits, signaling runPingPong to stop.
		done := make(chan struct{})
		defer close(done)

		// Start the ping/pong keepalive in a separate goroutine.
		util.SafeGoNamed("exec-pingpong:"+sessionID, func() { h.runPingPong(conn, sessionID, done) })

		// Use an independent context so the terminal session survives beyond
		// the HTTP request lifecycle. The session manages its own shutdown
		// via WebSocket close or idle timeout.
		sessionCtx, sessionCancel := h.sessionContext()
		defer sessionCancel()

		// Run blocks until the session ends (user disconnects, exit, or idle timeout).
		err := session.Run(sessionCtx, clientset)
		var noShell *NoShellError
		var refused *ExecRefusedError
		switch {
		case errors.As(err, &noShell):
			h.logger.Info().Str("session_id", sessionID).Str("shell", noShell.Shell).Msg("The container has no shell")
		case errors.As(err, &refused):
			// Run logged what the cluster said.
		case err != nil:
			h.logger.Error().Err(err).Str("session_id", sessionID).Msg("Terminal session error")
		}
		// Says how it ended, so the browser tries again only after a dropped connection.
		session.End(err)
	})
}

// nodeShellNode is the node k, a node shell pod, runs on, as the user
// reads the pod, or why it isn't known.
func nodeShellNode(ctx context.Context, clientset kubernetes.Interface, k nodeshell.Key) (string, error) {
	if clientset == nil {
		return "", fmt.Errorf("no clients to read node shell pod %s/%s", k.Namespace, k.Name)
	}
	ctx, cancel := context.WithTimeout(ctx, shellProbeTimeout)
	defer cancel()
	p, err := clientset.CoreV1().Pods(k.Namespace).Get(ctx, k.Name, metav1.GetOptions{})
	if err != nil {
		return "", fmt.Errorf("can't read node shell pod %s/%s to learn its node: %w", k.Namespace, k.Name, err)
	}
	if p.Spec.NodeName == "" {
		return "", fmt.Errorf("node shell pod %s/%s isn't on a node yet", k.Namespace, k.Name)
	}
	return p.Spec.NodeName, nil
}

// HandleLocalShell upgrades an HTTP request to a WebSocket connection and starts
// a local shell on the backend server via a real PTY. It is off unless KubeGlass
// starts with --local-shell (KUBEGLASS_ENABLE_LOCAL_SHELL=true), in local auth
// mode, outside a cluster and not read-only (see Server.localShellAllowed).
//
// SECURITY WARNING: This handler grants full interactive shell access on the host
// running KubeGlass. Any authenticated user with access to this endpoint can execute
// arbitrary commands with the privileges of the KubeGlass process. This is extremely
// dangerous in multi-tenant or internet-facing environments.
//
// Recommendations:
//   - Keep this DISABLED in production (KUBEGLASS_ENABLE_LOCAL_SHELL=false, the default).
//   - If enabled, restrict access via network policy, RBAC, or an additional
//     authorization layer that limits shell access to cluster administrators.
//   - Audit all shell sessions (the handler already logs session start/end).
//   - Run KubeGlass with the minimum necessary OS privileges (non-root, read-only
//     filesystem where possible) to limit the blast radius.
func (h *Handlers) HandleLocalShell(w http.ResponseWriter, r *http.Request) {
	if !h.IsLocalShellEnabled() {
		// "off" when --local-shell didn't ask for it, else why the server
		// kept it off (server.localShellAllowed), which Settings explains.
		code := h.localShellOff
		if code == "" {
			code = "off"
		}
		refuseLocalShell(w, r, code, "local shell is off: start KubeGlass with --local-shell (KUBEGLASS_ENABLE_LOCAL_SHELL=true), in local auth mode and outside a cluster")
		return
	}
	if code, why := h.localShellOnlyHere(r); code != "" {
		h.logger.Warn().Str("remote_addr", r.RemoteAddr).Str("listen", h.localShellListen).Msg("SECURITY: Local shell refused: " + why)
		refuseLocalShell(w, r, code, why)
		return
	}

	user := extractAuthUser(r)

	// Read the noColorInit query parameter from the frontend. When set to "1",
	// the user has disabled shell colorization in settings and wants to use
	// only their own RC configuration (kubecolor, custom aliases, etc.).
	noColorInit := r.URL.Query().Get("noColorInit") == "1"

	// Read the optional startDir query parameter. When set, the local shell
	// process starts in the specified directory instead of the server's cwd.
	// This lets users configure their shell to open at "/" (root), "$HOME",
	// or any other directory via the frontend settings.
	startDir := r.URL.Query().Get("startDir")
	if startDir != "" {
		// Expand $HOME to the actual home directory so the frontend can
		// send the literal string "$HOME" as a portable shorthand.
		if startDir == "$HOME" {
			if home := os.Getenv("HOME"); home != "" {
				startDir = home
			}
		}
		// Validate: must be absolute, no traversal, and must exist on disk.
		cleaned := filepath.Clean(startDir)
		if !filepath.IsAbs(cleaned) || strings.Contains(startDir, "..") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "startDir must be an absolute path without '..'"})
			return
		}
		if info, err := os.Stat(cleaned); err != nil || !info.IsDir() {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "startDir does not exist or is not a directory"})
			return
		}
		startDir = cleaned
	}

	// SECURITY WARNING: Local shell grants full server-side terminal access.
	// This is a high-privilege operation that should only be enabled in
	// trusted environments (e.g., development, air-gapped clusters).
	// In production, ensure this is disabled or protected by strong RBAC.
	h.logger.Warn().
		Str("user", user).
		Str("remote_addr", r.RemoteAddr).
		Msg("SECURITY: Local shell session requested - this grants server-side terminal access")

	conn, err := getUpgrader().Upgrade(w, r, nil)
	if err != nil {
		h.logger.Error().Err(err).Msg("Failed to upgrade HTTP to WebSocket for local shell")
		return
	}
	conn.SetReadLimit(maxMessageSize)
	suppressCloseLog(conn)

	sessionID := uuid.New().String()

	// AUDIT: Log a formal audit event for local shell sessions. This is the
	// highest-privilege operation - full server-side terminal access.
	h.logger.Warn().
		Str("audit", "local-shell").
		Str("session_id", sessionID).
		Str("user", user).
		Str("remote_addr", r.RemoteAddr).
		Str("start_dir", startDir).
		Msg("Local shell session started - highest privilege operation")

	wsConn := NewConnection(sessionID, conn)
	wsConn.UserID = user
	wsConn.SignIn = middleware.SignInSession(r.Context())
	wsConn.Workspace = session.GetSessionFromContext(r.Context())
	wsConn.SubscribeChannel("terminal:" + sessionID)
	if err := h.hub.Register(wsConn); err != nil {
		h.refuseRegistration(wsConn, err, "local shell connection")
		return
	}

	shell := localShellPath(os.Getenv("SHELL"))

	logger := h.logger.With().
		Str("component", "local-shell").
		Str("session_id", sessionID).
		Str("shell", shell).
		Logger()

	// Start the shell process with a PTY.
	// Use an independent context (not r.Context()) so the local shell session
	// survives beyond the HTTP request lifecycle. The session manages its own
	// shutdown via WebSocket close or idle timeout.
	ctx, cancel := h.sessionContext()

	// Write shell init scripts to disk before building the command.
	initDir := ensureShellInit()

	// Start the shell using its native rc-file mechanism to source the
	// KubeGlass color init. PTY injection (writing to stdin) is avoided
	// because it races with shell startup, corrupts cursor position, and
	// wipes any welcome banner.
	shellBase := filepath.Base(shell)
	var cmd *exec.Cmd
	switch {
	case strings.Contains(shellBase, "zsh") && initDir != "":
		// zsh: ZDOTDIR (set in env below) makes zsh load our wrapper
		// .zshrc which sources the user's real .zshrc then our init.
		cmd = exec.CommandContext(ctx, shell, "-l")
	case strings.Contains(shellBase, "bash") && initDir != "":
		// bash: --rcfile replaces ~/.bashrc. Our wrapper sources the
		// standard login files then our init.
		cmd = exec.CommandContext(ctx, shell, "--rcfile", filepath.Join(initDir, "bashrc"))
	default:
		cmd = exec.CommandContext(ctx, shell, "-l")
	}
	// Set the working directory if the user specified a startDir.
	if startDir != "" {
		cmd.Dir = startDir
	}

	// Build a minimal environment instead of inheriting the server's full
	// environment. This avoids leaking sensitive server-side env vars
	// (API keys, secrets, database URLs) into the user's shell session.
	cmd.Env = buildMinimalShellEnv(shell, initDir)

	// If the user disabled shell colorization, set KUBEGLASS_NO_SHELL_INIT=1
	// so the init script returns early and the user's own RC config takes over.
	if noColorInit {
		cmd.Env = append(cmd.Env, "KUBEGLASS_NO_SHELL_INIT=1")
	}

	// kubectl, helm and k9s in the shell start on the cluster KubeGlass shows.
	if kc := h.contextKubeconfig(initDir, r); kc != "" {
		cmd.Env = append(cmd.Env, "KUBECONFIG="+kc)
	}

	ptmx, err := pty.Start(cmd)
	if err != nil {
		logger.Error().Err(err).Msg("Failed to start PTY")
		sendWSError(conn, "Failed to start local shell")
		h.hub.Unregister(sessionID)
		cancel()
		return
	}

	// With enable_tmux, the shell runs in a tmux session that outlives the
	// WebSocket, so a reload or a dropped connection finds it as it was.
	// Closing the terminal's tab (terminal_close) ends it.
	var (
		tmuxSession string
		tmuxEnd     *TmuxManager
	)
	if h.tmux {
		tmuxMgr, tmuxErr := NewTmuxManager()
		if tmuxErr != nil {
			logger.Warn().Err(tmuxErr).Msg("Tmux requested but not available - falling back to plain shell")
		} else {
			// The same session for the same tab each time, so it reattaches.
			tmuxName, tmuxErr := tmuxMgr.FindOrCreateSession(tmuxSessionName(user, r.URL.Query().Get("tab")), cmd.Env)
			if tmuxErr != nil {
				logger.Warn().Err(tmuxErr).Msg("Failed to create tmux session - falling back to plain shell")
			} else {
				if attachErr := tmuxMgr.AttachSession(tmuxName, ptmx); attachErr != nil {
					logger.Warn().Err(attachErr).Msg("Failed to attach to tmux session - falling back to plain shell")
				} else {
					logger.Info().Str("tmux_session", tmuxName).Msg("Local shell wrapped in tmux session")
					tmuxSession, tmuxEnd = tmuxName, tmuxMgr
				}
			}
		}
	}

	// Shared state for the local shell session.
	var (
		writeMu      sync.Mutex
		lastActivity = time.Now().UnixNano()
		idleWarned   int32
		closed       int32
	)

	cleanup := func() {
		if !atomic.CompareAndSwapInt32(&closed, 0, 1) {
			return
		}

		cancel()
		_ = ptmx.Close()
		// Kill the process if it's still running.
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
		h.hub.Unregister(sessionID)
		logger.Info().Msg("Local shell session cleaned up")
	}

	// Helper to write a message to the WebSocket under the mutex.
	writeWSMessage := func(msg Message) error {
		data, err := json.Marshal(msg)
		if err != nil {
			return err
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		return conn.WriteMessage(websocket.TextMessage, data)
	}

	// Helper to send a warning or error the browser words from its code.
	sendLocalShellNotice := func(typ string, notice terminalNotice) {
		payload, _ := json.Marshal(notice)
		_ = writeWSMessage(Message{
			Type:      typ,
			SessionID: sessionID,
			Channel:   "terminal:" + sessionID,
			Payload:   payload,
			Timestamp: time.Now(),
		})
	}

	util.SafeGoNamed("local-shell:"+sessionID, func() {
		defer cleanup()

		// done is closed when this goroutine exits, signaling runPingPong to stop.
		done := make(chan struct{})
		defer close(done)

		// Start ping/pong keepalive.
		util.SafeGoNamed("local-shell-pingpong:"+sessionID, func() { h.runPingPong(conn, sessionID, done) })

		logger.Info().Msg("Local shell session started")

		// Goroutine 1: PTY stdout -> WebSocket, as binary messages byte for
		// byte (as TerminalSession.Write sends a pod's).
		util.SafeGoNamed("local-shell-pty-relay:"+sessionID, func() {
			buf := make([]byte, localShellReadBufSize)
			for {
				n, err := ptmx.Read(buf)
				if n > 0 {
					atomic.StoreInt64(&lastActivity, time.Now().UnixNano())
					atomic.StoreInt32(&idleWarned, 0)

					writeMu.Lock()
					werr := conn.WriteMessage(websocket.BinaryMessage, buf[:n])
					writeMu.Unlock()
					if werr != nil {
						logger.Debug().Err(werr).Msg("Failed to write local shell output to WebSocket")
					}
				}
				if err != nil {
					if err != io.EOF {
						logger.Debug().Err(err).Msg("PTY read error")
					}
					cancel()
					return
				}
			}
		})

		// Goroutine 2: Idle timeout watchdog (30 min, warning at 80%).
		util.SafeGoNamed("local-shell-idle-watchdog:"+sessionID, func() {
			ticker := time.NewTicker(idleCheckInterval)
			defer ticker.Stop()

			warningThreshold := time.Duration(float64(defaultIdleTimeout) * idleWarningThreshold)

			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					lastNano := atomic.LoadInt64(&lastActivity)
					idle := time.Since(time.Unix(0, lastNano))

					if idle > defaultIdleTimeout {
						logger.Warn().Dur("idle", idle).Msg("Local shell idle timeout - closing")
						sendLocalShellNotice(MessageTypeError, idleClosedNotice(defaultIdleTimeout))
						cancel()
						return
					}

					if idle > warningThreshold && atomic.CompareAndSwapInt32(&idleWarned, 0, 1) {
						remaining := defaultIdleTimeout - idle
						logger.Info().Dur("remaining", remaining).Msg("Sending idle timeout warning")
						sendLocalShellNotice(MessageTypeTerminalIdleWarning, idleCloseNotice(remaining, defaultIdleTimeout))
					}
				}
			}
		})

		// Main loop: WebSocket -> PTY (terminal_input & terminal_resize).

		// Per-connection rate limiter: prevents a single client from flooding
		// the local shell with messages.
		limiter := rate.NewLimiter(rateLimitPerSecond, rateLimitBurst)

		for {
			select {
			case <-ctx.Done():
				return
			default:
			}

			_, raw, err := conn.ReadMessage()
			if err != nil {
				if websocket.IsUnexpectedCloseError(err,
					websocket.CloseNormalClosure,
					websocket.CloseGoingAway,
					websocket.CloseNoStatusReceived,
				) {
					logger.Warn().Err(err).Msg("Unexpected WebSocket close in local shell")
				} else {
					logger.Debug().Msg("WebSocket closed (local shell)")
				}
				return
			}

			// Any successful read = client is alive. Extend the deadline so
			// the connection survives even if a WS-level pong is delayed.
			_ = conn.SetReadDeadline(time.Now().Add(pingInterval + pongTimeout))

			if h.hub != nil {
				h.hub.RecordMessageReceived()
			}

			// Rate limiting: drop messages if the client is sending too fast.
			if !limiter.Allow() {
				logger.Warn().Msg("Rate limit exceeded in local shell - dropping message")
				continue
			}

			var msg Message
			if err := json.Unmarshal(raw, &msg); err != nil {
				logger.Warn().Err(err).Msg("Failed to parse incoming WebSocket message")
				continue
			}

			switch msg.Type {
			case MessageTypeTerminalInput:
				var input string
				if err := json.Unmarshal(msg.Payload, &input); err != nil {
					logger.Warn().Err(err).Msg("Failed to unmarshal terminal input")
					continue
				}
				atomic.StoreInt64(&lastActivity, time.Now().UnixNano())
				atomic.StoreInt32(&idleWarned, 0)
				if typed(input) {
					h.hub.Used(sessionID)
				}
				if _, err := ptmx.WriteString(input); err != nil {
					logger.Debug().Err(err).Msg("PTY write error")
					return
				}

			case MessageTypeTerminalResize:
				var size TerminalSize
				if err := json.Unmarshal(msg.Payload, &size); err != nil {
					logger.Warn().Err(err).Msg("Failed to unmarshal terminal resize")
					continue
				}
				if size.Cols == 0 || size.Rows == 0 || size.Cols > maxTerminalDimension || size.Rows > maxTerminalDimension {
					logger.Warn().Uint16("cols", size.Cols).Uint16("rows", size.Rows).Msg("Ignoring invalid resize")
					continue
				}
				if err := pty.Setsize(ptmx, &pty.Winsize{
					Cols: size.Cols,
					Rows: size.Rows,
				}); err != nil {
					logger.Warn().Err(err).Msg("Failed to resize PTY")
				}

			case MessageTypeTerminalClose:
				// The user closed the tab: the shell ends, in tmux too.
				if tmuxEnd != nil {
					if err := tmuxEnd.KillSession(tmuxSession); err != nil {
						logger.Warn().Err(err).Str("tmux_session", tmuxSession).Msg("Failed to end the tmux session of a closed tab")
					}
				}
				return

			case "ping":
				// Client-side keepalive - just ignore. The read itself already
				// resets the read deadline via the pong handler path, and the
				// message keeps any intermediate proxies/LBs from timing out.

			default:
				logger.Warn().Str("type", msg.Type).Msg("Unknown message type in local shell")
			}
		}
	})
}

// localShellPath is the shell to start for the shell on this computer:
// the user's $SHELL (env) when it is an absolute path that /etc/shells
// lists and that can be run, as a login would start it, else the first of
// /bin/zsh, /bin/bash and /bin/sh that exists. $SHELL comes from the
// environment of whoever started KubeGlass; nothing in a request picks
// the shell.
func localShellPath(env string) string {
	if env != "" && filepath.IsAbs(env) && listedShell(env) && runnable(env) {
		return env
	}
	for _, candidate := range []string{"/bin/zsh", "/bin/bash", "/bin/sh"} {
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return "/bin/sh"
}

// etcShells lists the login shells this computer allows.
var etcShells = "/etc/shells"

// listedShell reports whether etcShells lists path.
func listedShell(path string) bool {
	data, err := os.ReadFile(etcShells)
	if err != nil {
		return false
	}
	for line := range strings.SplitSeq(string(data), "\n") {
		if line = strings.TrimSpace(line); line != "" && !strings.HasPrefix(line, "#") && filepath.Clean(line) == filepath.Clean(path) {
			return true
		}
	}
	return false
}

// runnable reports whether path is a file someone may run.
func runnable(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0
}

// LocalShellConfig is how the shell on this computer is set up.
type LocalShellConfig struct {
	// On offers it: --local-shell asked for it and nothing rules it out
	// (server.localShellAllowed).
	On bool
	// Off is why --local-shell didn't turn it on, a code the UI explains,
	// or "".
	Off string
	// Tmux runs its sessions in tmux, so they outlive a closed tab.
	Tmux bool
	// Listen is the address KubeGlass listens on. HandleLocalShell refuses
	// a shell unless it is one only this computer reaches.
	Listen string
}

// ConfigureLocalShell sets the shell on this computer up. Call it once,
// before serving.
func (h *Handlers) ConfigureLocalShell(c LocalShellConfig) {
	h.localShell = c.On
	h.localShellOff = c.Off
	h.tmux = c.Tmux
	h.localShellListen = c.Listen
}

// LocalShellOff is why --local-shell didn't turn the shell on this
// computer on, as a code (see server.localShellAllowed), or "".
func (h *Handlers) LocalShellOff() string {
	return h.localShellOff
}

// refuseLocalShell refuses a shell on this computer. A WebSocket handshake
// is upgraded and closed with 4403 and LocalShellRefusedReason+code, which
// the tab shows: a 403 before the upgrade reaches the page as a dropped
// connection, which it would try again. Another request gets a 403 that
// says why.
func refuseLocalShell(w http.ResponseWriter, r *http.Request, code, why string) {
	if websocket.IsWebSocketUpgrade(r) {
		Refuse(w, r, middleware.WSCloseCode(http.StatusForbidden), LocalShellRefusedReason+code)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusForbidden)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": why})
}

// LocalShellRefusedReason starts the close reason of a refused shell on
// this computer, before its code: off, or why the server kept it off
// (exposed, read_only, auth_mode, in_cluster, windows), or what
// localShellOnlyHere found (listen, peer, proxy, host, origin). The UI
// knows them.
const LocalShellRefusedReason = "local_shell_refused: "

// localShellOnlyHere is why a shell on this computer is refused although
// it is on, as a code and in words, or "". HandleLocalShell checks for itself, as the server does
// before it turns the shell on, that KubeGlass listens on a loopback
// address, and that the request comes from this computer's own browser:
// from a loopback address, for localhost, a name under .localhost or a
// loopback address, with an Origin that is a page there (a browser always
// sends one on a WebSocket handshake), and with none of the headers a
// proxy adds (middleware.ProxyHeader). A proxy on this computer (nginx,
// Caddy, tailscale serve) would hand the shell to whoever reaches it.
// One that rewrites Host and Origin to this computer and adds none of
// those headers can't be told from a program here.
func (h *Handlers) localShellOnlyHere(r *http.Request) (code, why string) {
	if !config.IsLoopbackListen(h.localShellListen) {
		return "listen", "the shell on this computer is off: KubeGlass listens on " + h.localShellListen + ", where other computers can reach it"
	}
	if !middleware.IsLoopbackAddr(r.RemoteAddr) {
		return "peer", "the shell on this computer opens only from this computer, not from other computers"
	}
	if header := middleware.ProxyHeader(r); header != "" {
		return "proxy", "the shell on this computer opens only for a browser on this computer, not through a proxy (the request has " + header + ")"
	}
	if !middleware.IsLoopbackHost(r.Host) {
		return "host", "the shell on this computer opens only at localhost or 127.0.0.1, not at " + r.Host
	}
	if origin := r.Header.Get("Origin"); !middleware.IsLoopbackOrigin(origin) {
		if origin == "" {
			return "origin", "the shell on this computer opens only for a browser on this computer, which sends the page's Origin; this request has none"
		}
		return "origin", "the shell on this computer opens only for a page on this computer, not one from " + origin
	}
	return "", ""
}

// IsLocalShellEnabled reports whether the local shell is on: a shell on the
// computer KubeGlass runs on, which is off unless KubeGlass was started with
// --local-shell (see server.localShellAllowed).
func (h *Handlers) IsLocalShellEnabled() bool {
	return h.localShell
}

// contextKubeconfig is a KUBECONFIG for the local shell that selects the
// cluster the request is for (?cluster=, or the session's): a small file
// that sets only current-context, ahead of the user's own kubeconfig. The
// first file that sets current-context wins, so nothing else changes, and
// the file holds no credentials. "" leaves KUBECONFIG as it is.
func (h *Handlers) contextKubeconfig(initDir string, r *http.Request) string {
	if initDir == "" || h.kubeManager == nil {
		return ""
	}
	name := middleware.RequestedCluster(r)
	if name == "" {
		if c := k8s.ClientsFrom(r.Context()); c != nil {
			name = c.Context
		}
	}
	if name == "" {
		name = h.kubeManager.CurrentContext()
	}
	contexts, err := h.kubeManager.ListContexts()
	if err != nil || !slices.ContainsFunc(contexts, func(c k8s.ContextInfo) bool { return c.Name == name }) {
		return ""
	}
	body, err := yaml.Marshal(map[string]any{"apiVersion": "v1", "kind": "Config", "current-context": name})
	if err != nil {
		return ""
	}
	sum := sha256.Sum256([]byte(name))
	dir := filepath.Join(initDir, "contexts")
	file := filepath.Join(dir, hex.EncodeToString(sum[:8])+".yaml")
	if os.MkdirAll(dir, 0o700) != nil || os.WriteFile(file, body, 0o600) != nil {
		return ""
	}
	rest := os.Getenv("KUBECONFIG")
	if rest == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return ""
		}
		rest = filepath.Join(home, ".kube", "config")
	}
	return file + string(os.PathListSeparator) + rest
}

// shellInitScript is sourced in every local shell session.
//
// The script lives at ~/.config/kubeglass/shell-init.sh and is regenerated
// on each server start so users always get the latest version. Users who
// want to customize can set KUBEGLASS_NO_SHELL_INIT=1 in their own rc file
// before the auto-source line executes.
const shellInitScript = `# KubeGlass Shell Color Enhancements
# Auto-sourced in KubeGlass terminal sessions.
# Set KUBEGLASS_NO_SHELL_INIT=1 in your .zshrc/.bashrc to disable.
[ "${KUBEGLASS_NO_SHELL_INIT:-0}" = "1" ] && return 0
export KUBEGLASS_SHELL_INIT=1

# ── Kubernetes / Helm output colorizer ──────────────────────────────
# Adds ANSI colors to table output. Interactive commands (exec, logs,
# edit, port-forward, etc.) pass through unmodified.
# Skipped if the user already has a kubectl/helm function or alias
# (e.g. kubecolor, custom wrapper) - user config always takes precedence.
__kg_colorize() {
  command awk '
    # ── Table header: bold blue (matches "NAME  READY  STATUS ..." style)
    NR==1 && /^[A-Z][A-Z_ -]+[A-Z] / {
      printf "\033[1;34m%s\033[0m\n", $0; fflush(); next
    }
    {
      line = $0

      # ── Detect row-level status for full-line tinting ──
      # Red rows: error/crash states -> entire line gets a subtle red tint
      if (line ~ /CrashLoopBackOff|ImagePullBackOff|ErrImagePull|OOMKilled|CreateContainerError|InvalidImageName|Error|Failed|failed|Evicted/) {
        printf "\033[31m%s\033[0m\n", line; fflush(); next
      }
      # Yellow rows: transitional/warning states
      if (line ~ /Pending|Terminating|Warning|ContainerCreating|PodInitializing|Unknown|NotReady/) {
        printf "\033[33m%s\033[0m\n", line; fflush(); next
      }
      # Green rows: healthy states
      if (line ~ /Running|Completed|Succeeded|Bound|Active|deployed/) {
        printf "\033[32m%s\033[0m\n", line; fflush(); next
      }
      # Dim rows: historical
      if (line ~ /superseded/) {
        printf "\033[90m%s\033[0m\n", line; fflush(); next
      }
      # Cyan: informational
      if (line ~ /Normal/) {
        printf "\033[36m%s\033[0m\n", line; fflush(); next
      }
      # Rows with True/False/Ready - highlight just the keywords
      gsub(/True/,  "\033[32mTrue\033[0m",  line)
      gsub(/False/, "\033[31mFalse\033[0m", line)
      gsub(/Ready/, "\033[32mReady\033[0m", line)
      gsub(/failed/,"\033[31mfailed\033[0m",line)
      print line; fflush()
    }
  '
}

# ── kubectl wrapper ─────────────────────────────────────────────────
# Wrap kubectl and helm to pipe table output through the colorizer.
# Since this script is sourced early (from .zshenv), the user's .zshrc
# runs AFTER and can override these with their own function/alias - no
# explicit "should wrap" guard needed, user config wins naturally.
# No "command -v" guard: on macOS, PATH isn't fully set up until
# /etc/zprofile (which runs after .zshenv). The function uses
# "command kubectl" internally which fails gracefully if not installed.
kubectl() {
  case "$1" in
    get|top|describe|events)
      command kubectl "$@" 2>&1 | __kg_colorize
      ;;
    *)
      command kubectl "$@"
      ;;
  esac
}

helm() {
  case "$1" in
    list|ls|status|history)
      command helm "$@" 2>&1 | __kg_colorize
      ;;
    *)
      command helm "$@"
      ;;
  esac
}

# ── Standard color aliases ─────────────────────────────────────────
alias grep='grep --color=auto' 2>/dev/null
alias egrep='egrep --color=auto' 2>/dev/null
alias fgrep='fgrep --color=auto' 2>/dev/null

# Colored ls - macOS uses -G, Linux uses --color
if ls --color=auto / >/dev/null 2>&1; then
  alias ls='ls --color=auto'
else
  alias ls='ls -G'
fi

# Colored diff (GNU diff ≥3.4)
if diff --color=auto /dev/null /dev/null >/dev/null 2>&1; then
  alias diff='diff --color=auto'
fi

# ── Fallback colored prompt ────────────────────────────────────────
# Only set when the user has no custom prompt (bare default).
if [ -n "$ZSH_VERSION" ]; then
  if [[ "$PROMPT" == "%m%# " || "$PROMPT" == "%# " || "$PROMPT" == "%% " ]]; then
    PROMPT='%F{cyan}%n%f@%F{blue}%m%f:%F{green}%~%f %F{yellow}$%f '
  fi
elif [ -n "$BASH_VERSION" ]; then
  case "$PS1" in
    '\s-\v\$ '|'$ '|'')
      PS1='\[\033[36m\]\u\[\033[0m\]@\[\033[34m\]\h\[\033[0m\]:\[\033[32m\]\w\[\033[0m\] \[\033[33m\]\$\[\033[0m\] '
      ;;
  esac
fi
`

// ensureShellInit writes the KubeGlass shell init scripts to
// ~/.config/kubeglass/, creating all wrapper files needed for native
// shell rc-file integration (zsh ZDOTDIR, bash --rcfile).
// Returns the base directory path, or "" on failure.
func ensureShellInit() string {
	home := os.Getenv("HOME")
	if home == "" {
		return ""
	}
	dir := filepath.Join(home, ".config", "kubeglass")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return ""
	}

	// Write the main colorizer script.
	initPath := filepath.Join(dir, "shell-init.sh")
	if err := os.WriteFile(initPath, []byte(shellInitScript), 0o600); err != nil {
		return ""
	}

	// Create zsh wrapper directory with rc files that source the user's
	// real config first, then our init. ZDOTDIR is pointed here at runtime.
	zshDir := filepath.Join(dir, "zsh")
	if err := os.MkdirAll(zshDir, 0o700); err != nil {
		return dir
	}
	zshWrappers := map[string]string{
		".zshenv": "# KubeGlass zsh wrapper - sources real .zshenv then KubeGlass init\n" +
			"_kg_dir=\"${KG_ORIG_ZDOTDIR:-$HOME}\"\n" +
			"[ -f \"$_kg_dir/.zshenv\" ] && . \"$_kg_dir/.zshenv\"\n" +
			"# Source KubeGlass color init early so user's .zshrc can override.\n" +
			"# Guard: only in interactive shells, skip scripts & subshells.\n" +
			"[[ -o interactive ]] && [ -z \"$KUBEGLASS_SHELL_INIT\" ] && \\\n" +
			"  [ -f \"$HOME/.config/kubeglass/shell-init.sh\" ] && \\\n" +
			"  . \"$HOME/.config/kubeglass/shell-init.sh\"\n",
		".zprofile": "# KubeGlass zsh wrapper - sources real .zprofile\n" +
			"_kg_dir=\"${KG_ORIG_ZDOTDIR:-$HOME}\"\n" +
			"[ -f \"$_kg_dir/.zprofile\" ] && . \"$_kg_dir/.zprofile\"\n",
		".zshrc": "# KubeGlass zsh wrapper - sources real .zshrc\n" +
			"_kg_dir=\"${KG_ORIG_ZDOTDIR:-$HOME}\"\n" +
			"[ -f \"$_kg_dir/.zshrc\" ] && . \"$_kg_dir/.zshrc\"\n" +
			"# Restore ZDOTDIR so other tools see the real config directory.\n" +
			"ZDOTDIR=\"$_kg_dir\"\n",
		".zlogin": "# KubeGlass zsh wrapper - sources real .zlogin\n" +
			"_kg_dir=\"${KG_ORIG_ZDOTDIR:-$HOME}\"\n" +
			"[ -f \"$_kg_dir/.zlogin\" ] && . \"$_kg_dir/.zlogin\"\n",
	}
	for name, content := range zshWrappers {
		_ = os.WriteFile(filepath.Join(zshDir, name), []byte(content), 0o600)
	}

	// Bash wrapper: emulates login shell sourcing then adds our init.
	// Used with bash --rcfile so it replaces ~/.bashrc.
	bashRC := "# KubeGlass bash wrapper - sources standard login files then our init.\n" +
		"[ -f /etc/profile ] && . /etc/profile\n" +
		"for _kg_f in ~/.bash_profile ~/.bash_login ~/.profile; do\n" +
		"    [ -f \"$_kg_f\" ] && . \"$_kg_f\" && break\n" +
		"done\n" +
		"unset _kg_f\n" +
		"[ -f \"$HOME/.config/kubeglass/shell-init.sh\" ] && . \"$HOME/.config/kubeglass/shell-init.sh\"\n"
	_ = os.WriteFile(filepath.Join(dir, "bashrc"), []byte(bashRC), 0o600)

	return dir
}

// buildMinimalShellEnv constructs a minimal set of environment variables for
// a local shell session. Only well-known, non-sensitive variables are forwarded
// from the server process. This prevents leaking secrets, API keys, or other
// sensitive server configuration into the user's shell.
func buildMinimalShellEnv(shell, initDir string) []string {
	// Core identity and locale variables - always safe to forward.
	safeVars := []string{
		"HOME", "PATH", "USER", "LANG", "LOGNAME",
		// Locale variants - some shells need LC_ALL or LC_* for proper
		// character handling and sorting. macOS sets LC_ALL=UTF-8 frequently.
		"LC_ALL", "LC_CTYPE",
		// XDG base directories - needed by many CLI tools and completions
		// frameworks (oh-my-zsh, starship, etc.) to find config/data files.
		"XDG_DATA_DIRS", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
		// Zsh completion function path - critical for tab completion.
		// Without FPATH, zsh cannot find its built-in or user-installed
		// completion functions (e.g. _git, _docker, _kubectl).
		"FPATH",
		// ZDOTDIR is handled separately below for zsh shells.
		// Editor preferences - used by `git commit`, kubectl edit, etc.
		"EDITOR", "VISUAL",
		// macOS-specific: __CF_USER_TEXT_ENCODING, TMPDIR.
		"TMPDIR", "__CF_USER_TEXT_ENCODING",
		// LS_COLORS / LSCOLORS - forward the user's configured file-type
		// color mappings so `ls`, `tree`, `eza`, etc. render in color.
		"LS_COLORS", "LSCOLORS",
		// Prompt frameworks - forward env vars that popular prompt tools
		// (starship, powerlevel10k) rely on for configuration.
		"STARSHIP_CONFIG", "STARSHIP_CACHE",
		// Kubeconfig - needed so kubectl/helm/k9s in the shell session
		// can reach the cluster. This is a file path, not a secret.
		"KUBECONFIG",
	}

	env := []string{
		"TERM=xterm-256color",
		"COLORTERM=truecolor",
		"SHELL=" + shell,
		// macOS BSD ls and other tools require CLICOLOR=1 to emit
		// ANSI color codes. Without this, `ls` output is uncolored.
		"CLICOLOR=1",
		// Many modern CLI tools (Node.js chalk, npm, yarn, etc.) check
		// FORCE_COLOR to decide whether to emit color escape sequences.
		"FORCE_COLOR=1",
	}

	// For zsh: point ZDOTDIR to our wrapper directory so zsh loads our
	// .zshrc (which sources the user's real one first, then our init).
	// Save the user's original ZDOTDIR as KG_ORIG_ZDOTDIR.
	shellBase := filepath.Base(shell)
	if strings.Contains(shellBase, "zsh") && initDir != "" {
		env = append(env, "ZDOTDIR="+filepath.Join(initDir, "zsh"))
		if origZDOTDIR := os.Getenv("ZDOTDIR"); origZDOTDIR != "" {
			env = append(env, "KG_ORIG_ZDOTDIR="+origZDOTDIR)
		}
	} else if val := os.Getenv("ZDOTDIR"); val != "" {
		env = append(env, "ZDOTDIR="+val)
	}

	// For sh/dash/ksh: ENV is read on interactive startup.
	if initDir != "" && !strings.Contains(shellBase, "zsh") && !strings.Contains(shellBase, "bash") {
		env = append(env, "ENV="+filepath.Join(initDir, "shell-init.sh"))
	}

	for _, key := range safeVars {
		if val := os.Getenv(key); val != "" {
			env = append(env, key+"="+val)
		}
	}
	return env
}

// shellEnv is what a pod shell on the kubeconfig context execContext is
// started with: KUBEGLASS_CONTEXT and KUBEGLASS_CLUSTER, both the context's
// name, so a prompt (PS1) can show the cluster the shell is on. Both are
// set whether or not the terminal named its cluster.
func shellEnv(execContext string) map[string]string {
	if execContext == "" {
		return nil
	}
	return map[string]string{"KUBEGLASS_CONTEXT": execContext, "KUBEGLASS_CLUSTER": execContext}
}
