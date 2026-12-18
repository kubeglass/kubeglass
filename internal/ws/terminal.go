// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/remotecommand"
	utilexec "k8s.io/client-go/util/exec"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Configuration defaults for terminal sessions.

const (
	// defaultIdleTimeout is how long a terminal session can be idle (no input or
	// output) before we automatically close it. This prevents abandoned sessions
	// from leaking container resources.
	//
	// 30 minutes is generous enough for debugging sessions while still preventing
	// indefinite resource leaks from forgotten tabs.
	defaultIdleTimeout = 30 * time.Minute

	// idleCheckInterval is how often the idle timeout watchdog runs. A shorter
	// interval means faster detection but slightly more CPU overhead.
	idleCheckInterval = 30 * time.Second

	// idleWarningThreshold is how far into the idle period we send a warning
	// to the client. At 80% of the timeout, we notify: "Session will close
	// in 6 minutes due to inactivity."
	idleWarningThreshold = 0.8

	// defaultInputBufferSize is the capacity of the channel that buffers user
	// keystrokes before they are consumed by the SPDY executor's Read() call.
	// 256 slots of ~small byte slices = trivial memory cost.
	defaultInputBufferSize = 256

	// defaultResizeBufferSize is the capacity of the terminal resize event queue.
	// Resize events are infrequent but bursty (the user drags the window edge).
	defaultResizeBufferSize = 16

	// shellDetectTimeout is the maximum total time allowed for all shell detection probes.
	shellDetectTimeout = 5 * time.Second

	// shellProbeTimeout is the maximum time allowed for a single shell probe exec.
	shellProbeTimeout = 3 * time.Second

	// rbacRecheckInterval is how often we re-validate the user's exec permission
	// via a SelfSubjectAccessReview. This closes the window where a user's RBAC is
	// revoked but an existing session continues.
	rbacRecheckInterval = 60 * time.Second

	// maxAbsoluteSessionLifetime is the hard upper bound on how long any single
	// terminal session can remain open, regardless of activity. This mitigates
	// credential/session hijacking risks where a compromised session stays open
	// indefinitely as long as it remains active.
	maxAbsoluteSessionLifetime = 8 * time.Hour
)

// shellCandidates is the ordered list of shells to try during auto-detection.
// bash is preferred for tab completion and history; sh is the POSIX fallback;
// ash covers Alpine/BusyBox containers.
//
// IMMUTABLE: This slice must not be modified after package init. It is shared
// across all concurrent shell-detection goroutines without synchronization.
var shellCandidates = []string{"/bin/bash", "/bin/sh", "/bin/ash"}

// TerminalSize - matches the xterm.js resize payload.

// TerminalSize represents the dimensions of a terminal, matching the structure
// that xterm.js sends when the user resizes the terminal pane.
type TerminalSize struct {
	// Cols is the number of character columns in the terminal.
	Cols uint16 `json:"cols"`
	// Rows is the number of character rows in the terminal.
	Rows uint16 `json:"rows"`
}

// TerminalSessionConfig - all knobs for a terminal session.

// TerminalSessionConfig holds the parameters required to create a terminal session.
type TerminalSessionConfig struct {
	// Context is the kubeconfig context of the cluster the pod is in.
	Context string

	Namespace string

	PodName string

	// ContainerName is the specific container within the pod. If empty, Run
	// picks the one kubectl would: the default-container annotation's, else
	// the first.
	ContainerName string

	// Command is the command to execute inside the container.
	// If empty, shell auto-detection probes for bash -> sh -> ash.
	Command []string

	// Env holds additional environment variables to inject into the exec
	// session. Exec can't set variables, so a shell command is started
	// through itself with them exported (see withEnv); other commands run
	// without them.
	Env map[string]string

	// IdleTimeout overrides the default idle timeout. Set to 0 to disable.
	IdleTimeout time.Duration
}

// TerminalSession - the bridge between WebSocket and SPDY exec.

// TerminalSession bridges a WebSocket connection to a Kubernetes remotecommand
// exec stream. It implements io.Reader, io.Writer, and
// remotecommand.TerminalSizeQueue so it can be passed directly to the SPDY
// executor.
//
//	single-writer discipline).
type TerminalSession struct {
	// id is a unique identifier for this terminal session (UUID).
	id string

	// user is the authenticated user who created this session.
	// Used for per-user session limits and audit logging.
	user string

	// createdAt records when this session was created (for audit / duration tracking).
	createdAt time.Time

	// sessionType identifies the kind of terminal session: "pod-exec" or "local-shell".
	sessionType string

	// config holds the pod/container/command parameters.
	config TerminalSessionConfig

	// restConfig is a snapshot of the REST config at session creation time.
	// This allows the terminal to survive cluster context switches.
	restConfig *rest.Config

	// conn is the WebSocket connection to the browser.
	conn *websocket.Conn

	// hub is referenced so we can record metrics and unregister on close.
	hub *Hub

	// inputCh buffers keystrokes from the browser until Read() consumes them.
	// Typed as []byte because the SPDY executor calls Read(p []byte).
	inputCh chan []byte

	// resizeCh buffers terminal resize events from the browser.
	resizeCh chan *remotecommand.TerminalSize

	// cancel is the context cancel function - calling it terminates the session.
	cancel context.CancelFunc

	// doneCh is closed when the session has fully terminated.
	doneCh chan struct{}

	// lastActivity tracks the time of the last stdin/stdout activity.
	// Updated atomically (Unix timestamp in nanoseconds).
	lastActivity int64

	// idleWarned tracks whether we've already sent the idle warning for the
	// current idle period. Reset on any activity. Accessed atomically.
	idleWarned int32

	// closed prevents double-close.
	closed int32

	// readDone is closed when the read pump returns: the WebSocket closed.
	readDone chan struct{}

	// writeMu serializes writes to the WebSocket connection.
	// gorilla/websocket requires that only one goroutine writes at a time.
	writeMu sync.Mutex

	// configMu guards config.ContainerName, which Run sets when none was
	// asked for, against readers on other goroutines (the session list,
	// Close from a kill).
	configMu sync.RWMutex

	// readBuf holds overflow data from a previous Read() call when the
	// incoming data exceeded the caller's buffer size.
	readBuf []byte

	// recheckEvery is how often the exec permission is checked again;
	// rbacRecheckInterval unless a test shortens it.
	recheckEvery time.Duration

	// outputBuffer retains the last lines of terminal output, where Run
	// looks for the runtime's word that the shell doesn't exist.
	outputBuffer *OutputRingBuffer

	// logger is scoped to this session for structured correlation.
	logger zerolog.Logger
}

// Compile-time checks: TerminalSession must satisfy these interfaces.
var (
	_ remotecommand.TerminalSizeQueue = (*TerminalSession)(nil)
	_ io.Reader                       = (*TerminalSession)(nil)
	_ io.Writer                       = (*TerminalSession)(nil)
)

// NewTerminalSession prepares a terminal session for execution.
//
// It does NOT start the exec stream - call Run() to begin execution.
func NewTerminalSession(id string, conn *websocket.Conn, hub *Hub, cfg TerminalSessionConfig, restConfig *rest.Config, user, sessionType string) *TerminalSession {
	// Apply defaults.
	if cfg.IdleTimeout == 0 {
		cfg.IdleTimeout = defaultIdleTimeout
	}
	if sessionType == "" {
		sessionType = "pod-exec"
	}

	now := time.Now()
	return &TerminalSession{
		id:           id,
		user:         user,
		createdAt:    now,
		sessionType:  sessionType,
		config:       cfg,
		restConfig:   restConfig,
		conn:         conn,
		hub:          hub,
		inputCh:      make(chan []byte, defaultInputBufferSize),
		resizeCh:     make(chan *remotecommand.TerminalSize, defaultResizeBufferSize),
		doneCh:       make(chan struct{}),
		readDone:     make(chan struct{}),
		lastActivity: now.UnixNano(),
		recheckEvery: rbacRecheckInterval,
		outputBuffer: NewOutputRingBuffer(defaultRingBufferCapacity),
		logger: log.With().
			Str("component", "terminal").
			Str("session_id", id).
			Str("pod", cfg.PodName).
			Str("namespace", cfg.Namespace).
			Str("user", user).
			Logger(),
	}
}

// io.Reader implementation - feeds stdin to the container.

// Read satisfies io.Reader. The SPDY executor calls this to get stdin data.
//
// If the session is terminated, io.EOF is returned so the executor knows
// stdin is closed.
//
// When the incoming data exceeds the caller's buffer size, the remainder is
// buffered internally and returned on subsequent Read() calls. This prevents
// data loss during programmatic paste operations that send large chunks.
func (ts *TerminalSession) Read(p []byte) (int, error) {
	// If there is remaining data from a previous read, drain it first.
	if len(ts.readBuf) > 0 {
		n := copy(p, ts.readBuf)
		ts.readBuf = ts.readBuf[n:]
		return n, nil
	}

	select {
	case data, ok := <-ts.inputCh:
		if !ok {
			// Channel closed - session is done.
			return 0, io.EOF
		}
		// Update last-activity timestamp for idle timeout tracking.
		atomic.StoreInt64(&ts.lastActivity, time.Now().UnixNano())
		// Reset idle warning flag - user is active again.
		atomic.StoreInt32(&ts.idleWarned, 0)
		// Copy as many bytes as the caller's buffer can hold.
		n := copy(p, data)
		// Buffer the remainder for subsequent Read() calls to prevent data loss.
		if n < len(data) {
			ts.readBuf = data[n:]
		}
		return n, nil
	case <-ts.doneCh:
		return 0, io.EOF
	}
}

// io.Writer implementation - sends stdout/stderr to the browser.

// Write satisfies io.Writer. The SPDY executor calls this when the container
// produces output on stdout or stderr.
//
// Each call writes the output to the WebSocket as one binary message, byte
// for byte, synchronously (under the write mutex). A UTF-8 character the
// exec stream splits between two calls arrives whole in the terminal, which
// decodes the bytes as a stream; text messages stay JSON (errors, warnings,
// the exit code).
func (ts *TerminalSession) Write(p []byte) (int, error) {
	// Update activity timestamp.
	atomic.StoreInt64(&ts.lastActivity, time.Now().UnixNano())
	// Reset idle warning flag - output means the session is alive.
	atomic.StoreInt32(&ts.idleWarned, 0)

	// Keep the output for the missing-shell check.
	if ts.outputBuffer != nil {
		ts.outputBuffer.PushBytes(p)
	}

	// Write to WebSocket under the mutex (gorilla requires single-writer).
	ts.writeMu.Lock()
	err := ts.conn.WriteMessage(websocket.BinaryMessage, p)
	ts.writeMu.Unlock()

	if err != nil {
		ts.logger.Error().Err(err).Msg("Failed to write terminal output to WebSocket")
		return 0, fmt.Errorf("write terminal output to WebSocket: %w", err)
	}

	return len(p), nil
}

// remotecommand.TerminalSizeQueue implementation.

// Next returns the next terminal resize event. It blocks until a resize event
// is available or the session terminates (returns nil).
//
// This is called by the SPDY executor in its own goroutine. Each call to Next()
// corresponds to a SIGWINCH-like resize signal sent to the process in the pod.
func (ts *TerminalSession) Next() *remotecommand.TerminalSize {
	select {
	case size, ok := <-ts.resizeCh:
		if !ok {
			return nil
		}
		ts.logger.Debug().
			Uint16("cols", size.Width).
			Uint16("rows", size.Height).
			Msg("Terminal resized")
		return size
	case <-ts.doneCh:
		return nil
	}
}

// Shell auto-detection.

// NoShellError means the container's image has no shell to open: none of
// shellCandidates, or not the one asked for (Shell). The browser shows what
// else there is to do (a debug container, the logs) instead of trying again.
type NoShellError struct {
	// Shell is the shell that was asked for, or "" when KubeGlass looked
	// for any of shellCandidates.
	Shell string
}

func (e *NoShellError) Error() string {
	if e.Shell != "" {
		return fmt.Sprintf("the container's image has no %s", e.Shell)
	}
	return "the container's image has no shell (looked for " + strings.Join(shellCandidates, ", ") + ")"
}

// probeOutcome is what running a shell in the container showed.
type probeOutcome int

const (
	// shellUnknown: the probe failed for another reason (the container
	// isn't running, exec is forbidden, a timeout), which the real exec
	// will report. A probe that panicked counts as this.
	shellUnknown probeOutcome = iota
	// shellFound: the shell ran.
	shellFound
	// shellMissing: the image has no such program.
	shellMissing
)

// missingBinaryRe matches the container runtime's message for a program the
// image doesn't have, as runc, crun and CRI-O word it:
//
//	exec: "sh": executable file not found in $PATH
//	exec: "/bin/bash": stat /bin/bash: no such file or directory
var missingBinaryRe = regexp.MustCompile(`exec: "([^"]+)": (?:executable file not found|stat [^:]*: no such file or directory)`)

// missingBinary reports whether the runtime said, in the exec's error or
// output, that the image has no program called name.
func missingBinary(err error, output, name string) bool {
	text := output
	if err != nil {
		text += "\n" + err.Error()
	}
	for _, m := range missingBinaryRe.FindAllStringSubmatch(text, -1) {
		if m[1] == name {
			return true
		}
	}
	return false
}

// isShellName reports whether command is a POSIX-style shell (by its base
// name), which can take the session's environment through -c.
func isShellName(command string) bool {
	switch path.Base(command) {
	case "sh", "bash", "ash", "dash", "zsh", "ksh":
		return true
	}
	return false
}

// shellProbe runs a shell in the container. Its error is set only when the
// exec was refused (*ExecRefusedError, with shellUnknown): the exec of any
// shell would be refused the same way.
type shellProbe func(ctx context.Context, shell string) (probeOutcome, error)

// pickShell runs probe on every candidate at once and returns the first one,
// in shellCandidates' order, that ran. When every candidate is missing the
// image has no shell (*NoShellError). When none ran and the cluster refused
// one, it returns that refusal (*ExecRefusedError). When some probes failed
// for other reasons it falls back to /bin/sh, so the exec itself says what
// is wrong.
func pickShell(ctx context.Context, probe shellProbe) (string, error) {
	probeCtx, cancel := context.WithTimeout(ctx, shellDetectTimeout)
	defer cancel()

	outcomes := make([]probeOutcome, len(shellCandidates))
	refusals := make([]error, len(shellCandidates))
	var wg sync.WaitGroup
	for i, shell := range shellCandidates {
		wg.Add(1)
		util.SafeGoNamed("shell-probe", func() {
			defer wg.Done()
			outcomes[i], refusals[i] = probe(probeCtx, shell)
		})
	}
	wg.Wait()

	missing := 0
	for i, shell := range shellCandidates {
		switch outcomes[i] {
		case shellFound:
			return shell, nil
		case shellMissing:
			missing++
		case shellUnknown:
		}
	}
	if missing == len(shellCandidates) {
		return "", &NoShellError{}
	}
	for _, err := range refusals {
		if err != nil {
			return "", err
		}
	}
	return "/bin/sh", nil
}

// probeShell runs `<shell> -c "exit 0"` in the container. It needs nothing
// but the shell itself, so it tells an image without one (or without sh,
// which `sh -c "command -v …"` would need) from one that has it. An exec
// the cluster refused is returned as its *ExecRefusedError; a probe that
// ran out of time is only shellUnknown.
func probeShell(ctx context.Context, clientset kubernetes.Interface, restConfig *rest.Config, cfg TerminalSessionConfig, shell string) (probeOutcome, error) {
	// Use a tight timeout - we don't want slow probes to delay the session.
	probeCtx, cancel := context.WithTimeout(ctx, shellProbeTimeout)
	defer cancel()

	req := clientset.CoreV1().RESTClient().Post().
		Resource("pods").
		Namespace(cfg.Namespace).
		Name(cfg.PodName).
		SubResource("exec")

	execOpts := &corev1.PodExecOptions{
		Container: cfg.ContainerName,
		Command:   []string{shell, "-c", "exit 0"},
		Stdout:    true,
		Stderr:    true,
	}
	req.VersionedParams(execOpts, scheme.ParameterCodec)

	exec, err := k8s.NewExecutor(restConfig, req.URL())
	if err != nil {
		return shellUnknown, nil
	}
	return runShellProbe(probeCtx, exec, cfg.ContainerName, shell)
}

// runShellProbe runs the probe's exec and reads its result. client-go
// copies stdout and stderr in goroutines of their own, which may still
// write when a canceled stream returns, so the two share one buffer
// behind a lock: what either says reads as before, in the order it came.
func runShellProbe(ctx context.Context, exec remotecommand.Executor, container, shell string) (probeOutcome, error) {
	var out lockedBuffer
	err := exec.StreamWithContext(ctx, remotecommand.StreamOptions{
		Stdout: &out,
		Stderr: &out,
	})
	if refused := execRefusalOf(err, container); refused != nil && ctx.Err() == nil {
		return shellUnknown, refused
	}
	return probeOutcomeOf(err, out.String(), shell), nil
}

// lockedBuffer is a bytes.Buffer that several goroutines may write.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// probeOutcomeOf reads a probe's result. `exit 0` can't fail in a shell that
// runs, so the runtime's codes for a program that isn't there (127) or can't
// run (126) mean the image has no such shell; without a TTY that code is all
// the runtime says.
func probeOutcomeOf(err error, output, shell string) probeOutcome {
	var exit utilexec.ExitError
	switch {
	case err == nil:
		return shellFound
	case errors.As(err, &exit) && (exit.ExitStatus() == 127 || exit.ExitStatus() == 126):
		return shellMissing
	case missingBinary(err, output, shell):
		return shellMissing
	default:
		return shellUnknown
	}
}

// defaultContainerAnnotation names the container kubectl exec and logs use
// when none is given.
const defaultContainerAnnotation = "kubectl.kubernetes.io/default-container"

// defaultContainerOf is the container a shell opens in when none is named,
// as kubectl picks it: the one the default-container annotation names, else
// the first. The API server itself refuses an exec without a container in a
// pod with several.
func defaultContainerOf(pod *corev1.Pod) string {
	if want := pod.Annotations[defaultContainerAnnotation]; want != "" {
		for _, c := range pod.Spec.Containers {
			if c.Name == want {
				return want
			}
		}
		for _, c := range pod.Spec.EphemeralContainers {
			if c.Name == want {
				return want
			}
		}
	}
	if len(pod.Spec.Containers) > 0 {
		return pod.Spec.Containers[0].Name
	}
	return ""
}

// shellQuote quotes s for a POSIX shell.
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// envNameRe is what a shell takes as a variable name.
var envNameRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// withEnv is the command that starts command with env set. Exec can't set
// variables, so a shell sets them and then execs the command in its place:
//
//	bash -c 'export KUBEGLASS_CONTEXT='\''prod'\''; exec "$0" "$@"' bash
//
// That needs a shell, so only a shell command gets the variables; anything
// else runs as it is. (Prefixing `env K=V` failed in images without env.)
func withEnv(command []string, env map[string]string) []string {
	if len(env) == 0 || len(command) == 0 || !isShellName(command[0]) {
		return command
	}
	keys := make([]string, 0, len(env))
	for k := range env {
		if envNameRe.MatchString(k) {
			keys = append(keys, k)
		}
	}
	if len(keys) == 0 {
		return command
	}
	sort.Strings(keys)
	var script strings.Builder
	for _, k := range keys {
		script.WriteString("export " + k + "=" + shellQuote(env[k]) + "; ")
	}
	script.WriteString(`exec "$0" "$@"`)
	return append([]string{command[0], "-c", script.String()}, command...)
}

// Run - starts the exec stream (main lifecycle method).

// Run starts the terminal session's full lifecycle:
//  1. Starts the WebSocket read pump goroutine.
//  2. Picks the container (the pod's default when none is named) and the
//     shell (bash -> sh -> ash, when no command is given), and tells the
//     browser which (terminal_meta). An image without a shell ends the
//     session with a *NoShellError, which the browser is sent as a
//     "no_shell" error.
//  3. Starts the idle timeout, lifetime and RBAC watchdogs.
//  4. Creates a SPDY executor and runs the exec stream (blocking).
//  5. Cleans up when the stream ends.
//
// An exec the cluster refuses, in a probe or for the shell, ends the
// session with an *ExecRefusedError, which the browser is sent as an error
// with its code (sendRefused).
//
// It returns when the user disconnects, the shell exits, a watchdog ends
// the session, or the exec fails.
func (ts *TerminalSession) Run(ctx context.Context, clientset kubernetes.Interface) error {
	ctx, ts.cancel = context.WithCancel(ctx)
	defer ts.Close()

	// Audit log: session start.
	ts.logger.Info().
		Str("user", ts.user).
		Str("pod", ts.config.PodName).
		Str("namespace", ts.config.Namespace).
		Str("container", ts.config.ContainerName).
		Str("session_type", ts.sessionType).
		Msg("Audit: terminal session started")

	// The read pump starts first, so the browser's messages are read while
	// the shell is looked for, and its answer to a close is read too.
	util.SafeGoNamed("terminal-read-pump", func() { ts.readPump(ctx) })

	// A pod with several containers: the one kubectl would pick.
	if ts.config.ContainerName == "" {
		lookupCtx, cancel := context.WithTimeout(ctx, shellProbeTimeout)
		pod, err := clientset.CoreV1().Pods(ts.config.Namespace).Get(lookupCtx, ts.config.PodName, metav1.GetOptions{})
		cancel()
		if err == nil {
			ts.configMu.Lock()
			ts.config.ContainerName = defaultContainerOf(pod)
			ts.configMu.Unlock()
		}
	}

	probe := func(ctx context.Context, shell string) (probeOutcome, error) {
		return probeShell(ctx, clientset, ts.restConfig, ts.config, shell)
	}
	command := ts.config.Command
	if len(command) == 0 {
		// Alpine has ash, distroless and scratch images have nothing.
		ts.logger.Info().Msg("No command specified - detecting available shell")
		shell, err := pickShell(ctx, probe)
		var refused *ExecRefusedError
		if errors.As(err, &refused) {
			return ts.refuse(ctx, clientset, refused)
		}
		if err != nil {
			ts.logger.Info().Err(err).Msg("The container has no shell")
			ts.sendNoShell(err)
			return err
		}
		ts.logger.Info().Str("shell", shell).Msg("Shell detected")
		command = []string{shell}
	} else if isShellName(command[0]) {
		outcome, err := probe(ctx, command[0])
		var refused *ExecRefusedError
		if errors.As(err, &refused) {
			return ts.refuse(ctx, clientset, refused)
		}
		if outcome == shellMissing {
			err := &NoShellError{Shell: command[0]}
			ts.sendNoShell(err)
			return err
		}
	}
	ts.sendMeta(command[0])

	// The session's variables (KUBEGLASS_CONTEXT for a prompt), through the
	// shell; ts.config keeps the command as asked for, for snapshots.
	execCommand := withEnv(command, ts.config.Env)

	ts.logger.Info().
		Str("container", ts.config.ContainerName).
		Strs("command", execCommand).
		Msg("Starting terminal session")

	// build the exec request URL.
	//
	// We use the SubResource("exec") API on the Pod resource. This constructs
	// an URL like:
	//   /api/v1/namespaces/{ns}/pods/{pod}/exec?command=...&stdin=true&stdout=true&tty=true
	req := clientset.CoreV1().RESTClient().Post().
		Resource("pods").
		Namespace(ts.config.Namespace).
		Name(ts.config.PodName).
		SubResource("exec")

	// Build the PodExecOptions. We always enable stdin, stdout, and TTY.
	// Stderr is not needed when TTY is true (TTY merges stdout and stderr).
	execOpts := &corev1.PodExecOptions{
		Container: ts.config.ContainerName,
		Command:   execCommand,
		Stdin:     true,
		Stdout:    true,
		Stderr:    false, // TTY merges stderr into stdout.
		TTY:       true,
	}
	req.VersionedParams(execOpts, scheme.ParameterCodec)

	ts.logger.Debug().Str("url", req.URL().String()).Msg("Exec request URL built")

	// create the SPDY executor.
	//
	// The executor upgrades the HTTP connection to the kubelet into a SPDY
	// multiplexed stream, carrying stdin/stdout/resize channels.
	exec, err := k8s.NewExecutor(ts.restConfig, req.URL())
	if err != nil {
		ts.logger.Error().Err(err).Msg("Failed to create SPDY executor")
		ts.sendNotice(MessageTypeError, terminalNotice{Code: noticeExecFailed, Message: fmt.Sprintf("Failed to exec into pod: %v", err), Detail: err.Error()})
		return fmt.Errorf("create SPDY executor: %w", err)
	}

	// start the idle timeout watchdog.
	//
	// A ticker checks every 30 seconds whether the session has been idle for
	// longer than the configured timeout. At 80% of the timeout, it sends a
	// warning to the client. At 100%, it cancels the context.
	util.SafeGoNamed("terminal-idle-watchdog", func() { ts.idleTimeoutWatchdog(ctx) })

	// start the absolute session lifetime watchdog.
	//
	// Regardless of activity, no session may exceed maxAbsoluteSessionLifetime.
	// This mitigates credential hijacking via long-lived sessions.
	util.SafeGoNamed("terminal-lifetime-watchdog", func() { ts.absoluteLifetimeWatchdog(ctx) })

	// start periodic RBAC re-validation.
	//
	// Every rbacRecheckInterval, we issue a SelfSubjectAccessReview to verify the
	// user still has exec permission on the target pod. If the permission has
	// been revoked (e.g. RoleBinding deleted), the session is terminated.
	// This only runs for pod-exec sessions (not local-shell).
	if ts.sessionType == "pod-exec" {
		util.SafeGoNamed("terminal-rbac-recheck", func() { ts.rbacRecheckWatchdog(ctx, clientset) })
	}

	// run the SPDY stream.
	//
	// We pass `ts` as both stdin (io.Reader) and stdout (io.Writer), and as
	// the TerminalSizeQueue.
	ts.logger.Info().Msg("Starting SPDY exec stream")
	err = exec.StreamWithContext(ctx, remotecommand.StreamOptions{
		Stdin:             ts,
		Stdout:            ts,
		Tty:               true,
		TerminalSizeQueue: ts,
	})
	if err != nil {
		// Don't treat context cancellation as an error - it's normal cleanup.
		if ctx.Err() != nil {
			ts.logger.Info().Msg("Terminal session ended (context canceled)")
			return nil
		}
		// The probe ran but the command didn't start: the shell went away,
		// or a probe that couldn't tell fell back to a shell that isn't there.
		if isShellName(command[0]) && missingBinary(err, ts.outputBuffer.String(), command[0]) {
			noShell := &NoShellError{Shell: command[0]}
			if len(ts.config.Command) == 0 {
				noShell.Shell = ""
			}
			ts.sendNoShell(noShell)
			return noShell
		}
		// The cluster refused it, or didn't answer: the shell never started.
		if refused := execRefusalOf(err, ts.containerName()); refused != nil {
			return ts.refuse(ctx, clientset, refused)
		}
		// The shell ran and exited with a code other than 0 (exit 1, or 137
		// when its pod was deleted): it ended, it didn't fail to open.
		if code, ok := shellExitCode(err); ok {
			ts.logger.Info().Int("exit_code", code).Msg("Terminal session ended: the shell exited")
			ts.sendMessage(MessageTypeTerminalExit, map[string]int{"code": code})
			return nil
		}
		ts.logger.Error().Err(err).Msg("SPDY exec stream ended with error")
		ts.sendNotice(MessageTypeError, terminalNotice{Code: noticeStreamFailed, Message: fmt.Sprintf("Exec stream error: %v", err), Detail: err.Error()})
		return fmt.Errorf("exec stream: %w", err)
	}

	ts.logger.Info().Msg("Terminal session ended normally")
	return nil
}

// shellExitCode is the code a shell that ran exited with, from the error
// the exec stream ends with.
func shellExitCode(err error) (int, bool) {
	var exited utilexec.ExitError
	if errors.As(err, &exited) && exited.Exited() {
		return exited.ExitStatus(), true
	}
	return 0, false
}

// refuse tells the browser why the cluster refused the exec, and returns
// that. A debug container that isn't running has exited for good (an
// ephemeral container never starts again), so the refusal names the
// container it debugs, for which the browser can start another.
func (ts *TerminalSession) refuse(ctx context.Context, clientset kubernetes.Interface, refused *ExecRefusedError) error {
	if refused.Code == RefusedContainerNotRunning {
		refused.Target = ts.debugTarget(ctx, clientset)
	}
	ts.logger.Info().Str("code", refused.Code).Str("detail", refused.Detail).Msg("The cluster refused the exec")
	ts.sendRefused(refused)
	return refused
}

// debugTarget is the container the session's container debugs, when it is
// a debug container with a target; "" when it isn't, or the pod can't be read.
func (ts *TerminalSession) debugTarget(ctx context.Context, clientset kubernetes.Interface) string {
	name := ts.containerName()
	if name == "" {
		return ""
	}
	lookupCtx, cancel := context.WithTimeout(ctx, shellProbeTimeout)
	defer cancel()
	pod, err := clientset.CoreV1().Pods(ts.config.Namespace).Get(lookupCtx, ts.config.PodName, metav1.GetOptions{})
	if err != nil {
		return ""
	}
	for _, c := range pod.Spec.EphemeralContainers {
		if c.Name == name {
			return c.TargetContainerName
		}
	}
	return ""
}

// CloseNoShell is the close code of an exec WebSocket whose container has no
// shell (reason "no_shell"). The UI knows it and doesn't try again.
const CloseNoShell = 4412

// closeAnswerWait is how long End waits for the browser to answer its close.
const closeAnswerWait = 2 * time.Second

// End closes a standalone session's WebSocket with a code that says how it
// ended: 1000 when the shell exited or the session was closed, CloseNoShell
// for an image without a shell, 1011 when the exec failed. The browser tries
// again only after a connection drops (1006), not after any of these. End
// then waits a moment for the browser's answer, so the close isn't a reset
// that loses the messages sent just before it, such as the error saying why.
func (ts *TerminalSession) End(runErr error) {
	code, reason := websocket.CloseNormalClosure, ""
	var noShell *NoShellError
	switch {
	case errors.As(runErr, &noShell):
		code, reason = CloseNoShell, "no_shell"
	case runErr != nil:
		code, reason = websocket.CloseInternalServerErr, "exec_failed"
	}
	if ts.conn == nil {
		return
	}
	if err := ts.conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(writeWaitTimeout)); err != nil {
		return // already closed
	}
	timer := time.NewTimer(closeAnswerWait)
	defer timer.Stop()
	select {
	case <-ts.readDone:
	case <-timer.C:
	}
}

// readPump - reads messages from the WebSocket.

// readPump runs in its own goroutine and continuously reads messages from the
// WebSocket connection, dispatching them to the appropriate channel based on
// message type.
func (ts *TerminalSession) readPump(ctx context.Context) {
	defer func() {
		close(ts.readDone)
		ts.logger.Debug().Msg("Read pump exiting")
	}()

	for {
		// ReadMessage blocks until a message is available or the connection is
		// closed. Context cancellation is detected when the connection is closed
		// externally (via idle timeout watchdog, session Close(), or server
		// shutdown), which causes ReadMessage to return an error.
		//
		// NOTE: We intentionally do NOT use `select { case <-ctx.Done(): ...
		// default: conn.ReadMessage() }` here. That pattern contains a subtle
		// busy-loop: if ReadMessage returns immediately (e.g., on a broken
		// connection), the default case re-enters instantly, consuming 100% CPU.
		// Instead, we call ReadMessage directly and check for context
		// cancellation in the error path.
		_, raw, err := ts.conn.ReadMessage()
		if err != nil {
			// If shutdown was requested, exit quietly.
			select {
			case <-ctx.Done():
				return
			case <-ts.doneCh:
				return
			default:
			}

			// Expected errors: the client closed the tab, network failure, etc.
			if websocket.IsUnexpectedCloseError(err,
				websocket.CloseNormalClosure,
				websocket.CloseGoingAway,
				websocket.CloseNoStatusReceived,
			) {
				ts.logger.Warn().Err(err).Msg("Unexpected WebSocket close in terminal read pump")
			} else {
				ts.logger.Debug().Msg("WebSocket closed (terminal read pump)")
			}
			// Cancel the session - the exec stream will terminate.
			if ts.cancel != nil {
				ts.cancel()
			}
			return
		}

		// Any successful read = client is alive. Extend the deadline so
		// the connection survives even if a WS-level pong is delayed.
		_ = ts.conn.SetReadDeadline(time.Now().Add(pingInterval + pongTimeout))

		// Record the received message for hub metrics.
		if ts.hub != nil {
			ts.hub.RecordMessageReceived()
		}

		var msg Message
		if err := json.Unmarshal(raw, &msg); err != nil {
			ts.logger.Warn().Err(err).Msg("Failed to parse incoming WebSocket message")
			continue
		}

		// Dispatch based on message type.
		switch msg.Type {
		case MessageTypeTerminalInput:
			ts.handleInput(msg.Payload)
		case MessageTypeTerminalResize:
			ts.handleResize(msg.Payload)
		case "ping":
			// Client-side keepalive - silently accept. The read itself
			// resets the connection's read deadline, keeping it alive.
		default:
			ts.logger.Warn().Str("type", msg.Type).Msg("Unknown message type in terminal session")
		}
	}
}

// inputActivityThrottle controls how often we emit audit log entries for input
// activity. We log that input occurred (never the actual keystrokes) at most
// once per this interval to avoid flooding the audit log.
const inputActivityThrottle = 30 * time.Second

// terminalReports matches input that is only what the terminal in the page
// (xterm.js) sends by itself, in reply to the program in it or as the tab
// gains and loses focus: device attributes (CSI ? … c, CSI > … c), cursor
// position and status reports (CSI … R, CSI … n), mode and window reports
// (CSI ? … $ y, CSI … t), focus in and out (CSI I, CSI O), and OSC and DCS
// replies (colors, settings), each ended by BEL or ST.
var terminalReports = regexp.MustCompile(`^(?:\x1b\[[?>=]?[0-9;]*(?:c|R|n|\$y|t)|\x1b\[[IO]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$`)

// typed reports whether input is something a person typed (or pasted, or
// a mouse click): not only the terminal's own replies, which arrive as
// input too and don't count as use of the session (Hub.Used).
func typed(input string) bool {
	return input != "" && !terminalReports.MatchString(input)
}

// handleInput processes a terminal_input message by extracting the string payload
// and pushing it into the inputCh for the SPDY executor's Read() to consume.
func (ts *TerminalSession) handleInput(payload json.RawMessage) {
	var input string
	if err := json.Unmarshal(payload, &input); err != nil {
		ts.logger.Warn().Err(err).Msg("Failed to unmarshal terminal input payload")
		return
	}

	// Typing is use of the sign-in session, also with the page in the background.
	if ts.hub != nil && typed(input) {
		ts.hub.Used(ts.id)
	}

	// Throttled audit log: record that input activity occurred without logging
	// the actual keystrokes (which would be a security concern).
	now := time.Now()
	lastNano := atomic.LoadInt64(&ts.lastActivity)
	if now.Sub(time.Unix(0, lastNano)) > inputActivityThrottle {
		ts.logger.Info().
			Str("user", ts.user).
			Msg("Audit: terminal input activity")
	}

	// Non-blocking send: if the buffer is full, drop the keystroke.
	// In practice, the SPDY executor consumes input fast enough that this
	// almost never happens. The doneCh guard prevents a send on a channel
	// whose session has been closed.
	select {
	case ts.inputCh <- []byte(input):
	case <-ts.doneCh:
	default:
		ts.logger.Warn().Msg("Terminal input buffer full - dropping keystroke")
	}
}

// handleResize processes a terminal_resize message by extracting the cols/rows
// dimensions and pushing them into the resizeCh for the TerminalSizeQueue.
func (ts *TerminalSession) handleResize(payload json.RawMessage) {
	var size TerminalSize
	if err := json.Unmarshal(payload, &size); err != nil {
		ts.logger.Warn().Err(err).Msg("Failed to unmarshal terminal resize payload")
		return
	}

	// Validate dimensions - reject pathological sizes.
	if size.Cols == 0 || size.Rows == 0 {
		ts.logger.Warn().
			Uint16("cols", size.Cols).
			Uint16("rows", size.Rows).
			Msg("Ignoring zero-dimension resize")
		return
	}
	if size.Cols > 500 || size.Rows > 500 {
		ts.logger.Warn().
			Uint16("cols", size.Cols).
			Uint16("rows", size.Rows).
			Msg("Ignoring absurdly large resize")
		return
	}

	// Convert our TerminalSize to the remotecommand.TerminalSize type.
	rSize := &remotecommand.TerminalSize{
		Width:  size.Cols,
		Height: size.Rows,
	}

	// Non-blocking send: if the queue is full, replace the last pending resize.
	// The most recent resize is always the one that matters - intermediate sizes
	// are transient artifacts of the user dragging the window edge.
	// The doneCh guard prevents a send on a channel whose session has been closed.
	select {
	case ts.resizeCh <- rSize:
	case <-ts.doneCh:
		return
	default:
		// Drain one old event and push the new one.
		select {
		case <-ts.resizeCh:
		default:
		}
		select {
		case ts.resizeCh <- rSize:
		case <-ts.doneCh:
		default:
		}
	}
}

// idleTimeoutWatchdog - closes idle sessions with warning.

// idleTimeoutWatchdog periodically checks whether the session has been idle
// (no stdin/stdout activity) for longer than the configured timeout.
//
// At 80% of the timeout, a warning is sent to the client:
//
//	"Session will close in 6 minutes due to inactivity"
//
// At 100%, the session is forcefully terminated.
func (ts *TerminalSession) idleTimeoutWatchdog(ctx context.Context) {
	ticker := time.NewTicker(idleCheckInterval)
	defer ticker.Stop()

	warningThreshold := time.Duration(float64(ts.config.IdleTimeout) * idleWarningThreshold)

	for {
		select {
		case <-ctx.Done():
			return
		case <-ts.doneCh:
			return
		case <-ticker.C:
			lastNano := atomic.LoadInt64(&ts.lastActivity)
			lastTime := time.Unix(0, lastNano)
			idle := time.Since(lastTime)

			if idle > ts.config.IdleTimeout {
				ts.logger.Warn().
					Dur("idle", idle).
					Dur("timeout", ts.config.IdleTimeout).
					Msg("Terminal session idle timeout - closing")
				ts.sendNotice(MessageTypeError, idleClosedNotice(ts.config.IdleTimeout))
				if ts.cancel != nil {
					ts.cancel()
				}
				return
			}

			// Send a warning at the threshold (only once per idle period).
			if idle > warningThreshold && atomic.CompareAndSwapInt32(&ts.idleWarned, 0, 1) {
				remaining := ts.config.IdleTimeout - idle
				ts.logger.Info().
					Dur("remaining", remaining).
					Msg("Sending idle timeout warning to client")
				ts.sendNotice(MessageTypeTerminalIdleWarning, idleCloseNotice(remaining, ts.config.IdleTimeout))
			}
		}
	}
}

// absoluteLifetimeWatchdog - hard cap on session duration.

// absoluteLifetimeWatchdog enforces maxAbsoluteSessionLifetime, terminating
// the session regardless of activity. A 5-minute warning is sent before
// termination so the user can save their work.
func (ts *TerminalSession) absoluteLifetimeWatchdog(ctx context.Context) {
	deadline := ts.createdAt.Add(maxAbsoluteSessionLifetime)
	warningTime := deadline.Add(-5 * time.Minute)

	// Wait until the warning time.
	warnTimer := time.NewTimer(time.Until(warningTime))
	defer warnTimer.Stop()

	select {
	case <-ctx.Done():
		return
	case <-ts.doneCh:
		return
	case <-warnTimer.C:
		remaining := time.Until(deadline).Round(time.Second)
		ts.logger.Info().
			Time("deadline", deadline).
			Dur("remaining", remaining).
			Msg("Sending absolute lifetime warning to client")
		ts.sendNotice(MessageTypeTerminalIdleWarning, terminalNotice{
			Code:         noticeLifetimeClose,
			Message:      fmt.Sprintf("Warning: session will be terminated in %s (maximum lifetime %s reached)", remaining, maxAbsoluteSessionLifetime),
			Seconds:      int64(remaining.Seconds()),
			LimitSeconds: int64(maxAbsoluteSessionLifetime.Seconds()),
		})
	}

	// Wait until the actual deadline.
	killTimer := time.NewTimer(time.Until(deadline))
	defer killTimer.Stop()

	select {
	case <-ctx.Done():
		return
	case <-ts.doneCh:
		return
	case <-killTimer.C:
		ts.logger.Warn().
			Dur("lifetime", time.Since(ts.createdAt)).
			Msg("Terminal session absolute lifetime exceeded - closing")
		ts.sendNotice(MessageTypeError, terminalNotice{
			Code:         noticeLifetimeEnded,
			Message:      "Session closed: maximum lifetime of " + maxAbsoluteSessionLifetime.String() + " reached",
			LimitSeconds: int64(maxAbsoluteSessionLifetime.Seconds()),
		})
		if ts.cancel != nil {
			ts.cancel()
		}
	}
}

// rbacRecheckWatchdog periodically re-validates the exec permission on the
// target pod. If it is gone (e.g. a RoleBinding was deleted), the session is
// terminated with an error message to the client.
//
// clientset is the session's own: it acts as the identity the exec runs as
// (the signed-in user and groups, the user chosen with Act As, or
// KubeGlass's own credentials in local mode). A SelfSubjectAccessReview
// through it answers for exactly that identity, groups included; a
// SubjectAccessReview naming ts.user alone would deny everyone whose access
// comes from a group, and "local-user", who exists in no cluster.
//
// This closes the security gap where RBAC changes during a long-lived session
// would otherwise go undetected until the session ended naturally.
func (ts *TerminalSession) rbacRecheckWatchdog(ctx context.Context, clientset kubernetes.Interface) {
	every := ts.recheckEvery
	if every <= 0 {
		every = rbacRecheckInterval
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ts.doneCh:
			return
		case <-ticker.C:
			review := &authorizationv1.SelfSubjectAccessReview{
				Spec: authorizationv1.SelfSubjectAccessReviewSpec{
					ResourceAttributes: &authorizationv1.ResourceAttributes{
						Namespace:   ts.config.Namespace,
						Verb:        "create",
						Group:       "",
						Resource:    "pods",
						Subresource: "exec",
						Name:        ts.config.PodName,
					},
				},
			}

			reviewCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			result, err := clientset.AuthorizationV1().SelfSubjectAccessReviews().Create(reviewCtx, review, metav1.CreateOptions{})
			cancel()

			if apierrors.IsUnauthorized(err) || apierrors.IsForbidden(err) {
				// The API server no longer accepts the credential (a pasted
				// token was revoked or expired) or the identity it acts as,
				// so the permission can't be confirmed.
				ts.logger.Warn().Err(err).Str("user", ts.user).Msg("RBAC recheck refused - terminating terminal session")
				ts.sendNotice(MessageTypeError, terminalNotice{Code: noticeCredentialsRefused, Message: "Session terminated: the cluster no longer accepts your credentials"})
				if ts.cancel != nil {
					ts.cancel()
				}
				return
			}
			if err != nil {
				// Don't terminate on transient API errors - log and retry next tick.
				ts.logger.Warn().Err(err).Msg("RBAC recheck failed (will retry)")
				continue
			}

			if !result.Status.Allowed {
				ts.logger.Warn().
					Str("user", ts.user).
					Str("namespace", ts.config.Namespace).
					Str("pod", ts.config.PodName).
					Str("reason", result.Status.Reason).
					Msg("RBAC recheck denied - terminating terminal session")
				ts.sendNotice(MessageTypeError, terminalNotice{Code: noticeExecRevoked, Message: "Session terminated: your exec permission has been revoked"})
				if ts.cancel != nil {
					ts.cancel()
				}
				return
			}

			ts.logger.Debug().Msg("RBAC recheck passed")
		}
	}
}

// Helpers - error sending, cleanup.

// Codes of the warnings and errors a shell's socket sends, which the
// browser words itself (Terminal.tsx). The local shell sends the idle ones.
const (
	noticeIdleClose          = "idle_close"
	noticeIdleClosed         = "idle_closed"
	noticeLifetimeClose      = "lifetime_close"
	noticeLifetimeEnded      = "lifetime_ended"
	noticeCredentialsRefused = "credentials_refused"
	noticeExecRevoked        = "exec_revoked"
	noticeExecFailed         = "exec_failed"
	noticeStreamFailed       = "exec_stream_failed"
)

// terminalNotice is the payload of such a warning (terminal_idle_warning)
// or error. Message is the English, for clients that don't know the code.
type terminalNotice struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	// Seconds is how long until the session closes, in a warning.
	Seconds int64 `json:"seconds,omitempty"`
	// LimitSeconds is the limit it closes at: how long a session may be
	// idle, or how long it may last.
	LimitSeconds int64 `json:"limitSeconds,omitempty"`
	// Detail is what the cluster or the exec stream said.
	Detail string `json:"detail,omitempty"`
}

// idleCloseNotice warns that a session idle for most of timeout closes in
// remaining.
func idleCloseNotice(remaining, timeout time.Duration) terminalNotice {
	return terminalNotice{
		Code:         noticeIdleClose,
		Message:      fmt.Sprintf("Warning: session will close in %s due to inactivity", remaining.Round(time.Second)),
		Seconds:      int64(remaining.Round(time.Second).Seconds()),
		LimitSeconds: int64(timeout.Seconds()),
	}
}

// idleClosedNotice says a session closed after timeout without input or output.
func idleClosedNotice(timeout time.Duration) terminalNotice {
	return terminalNotice{Code: noticeIdleClosed, Message: "Session closed due to inactivity", LimitSeconds: int64(timeout.Seconds())}
}

// sendNotice sends a warning or error the browser words from its code. It
// is best-effort: on a broken connection it is dropped.
func (ts *TerminalSession) sendNotice(typ string, notice terminalNotice) {
	ts.sendMessage(typ, notice)
}

// sendNoShell tells the browser the container has no shell to open, as an
// error it can tell apart from others:
//
//	{"type":"error","payload":{"code":"no_shell","message":"…","shell":"","container":"app"}}
//
// Shell is the shell that was asked for, "" when none was.
func (ts *TerminalSession) sendNoShell(err error) {
	var noShell *NoShellError
	shell := ""
	if errors.As(err, &noShell) {
		shell = noShell.Shell
	}
	ts.sendMessage(MessageTypeError, map[string]string{
		"code":      "no_shell",
		"message":   err.Error(),
		"shell":     shell,
		"container": ts.config.ContainerName,
	})
}

// sendMeta tells the browser which container and shell the session runs,
// once they are chosen (a pod's default container, the shell found).
func (ts *TerminalSession) sendMeta(shell string) {
	ts.sendMessage(MessageTypeTerminalMeta, map[string]string{
		"shell":     shell,
		"container": ts.config.ContainerName,
	})
}

// sendMessage writes one message to the browser; a broken connection is
// only logged.
func (ts *TerminalSession) sendMessage(typ string, payload any) {
	if ts.conn == nil {
		return
	}
	body, err := json.Marshal(payload)
	if err != nil {
		ts.logger.Error().Err(err).Str("type", typ).Msg("Failed to marshal terminal message")
		return
	}
	data, err := json.Marshal(Message{
		Type:      typ,
		SessionID: ts.id,
		Channel:   "terminal:" + ts.id,
		Payload:   body,
		Timestamp: time.Now(),
	})
	if err != nil {
		ts.logger.Error().Err(err).Str("type", typ).Msg("Failed to marshal terminal message envelope")
		return
	}
	ts.writeMu.Lock()
	writeErr := ts.conn.WriteMessage(websocket.TextMessage, data)
	ts.writeMu.Unlock()
	if writeErr != nil {
		ts.logger.Debug().Err(writeErr).Str("type", typ).Msg("Failed to send terminal message")
	}
}

// containerName is the container the session runs in, "" until Run has
// picked the pod's default one.
func (ts *TerminalSession) containerName() string {
	ts.configMu.RLock()
	defer ts.configMu.RUnlock()
	return ts.config.ContainerName
}

// Close terminates the session and releases all resources.
// It is idempotent - safe to call multiple times (second call is a no-op).
func (ts *TerminalSession) Close() {
	if !atomic.CompareAndSwapInt32(&ts.closed, 0, 1) {
		return
	}

	// Audit log: session end with duration.
	duration := time.Since(ts.createdAt)
	ts.logger.Info().
		Str("user", ts.user).
		Str("pod", ts.config.PodName).
		Str("namespace", ts.config.Namespace).
		Str("container", ts.containerName()).
		Str("session_type", ts.sessionType).
		Dur("duration", duration).
		Msg("Audit: terminal session ended")

	// Signal all goroutines to stop. Read() and Next() will return via the
	// doneCh select case. We intentionally do NOT close inputCh and resizeCh
	// here because concurrent senders (handleInput, handleResize) may still
	// be in-flight and
	// would panic on a send to a closed channel. The channels will be garbage-
	// collected when the TerminalSession is no longer referenced.
	close(ts.doneCh)

	// Cancel the context if we haven't already.
	if ts.cancel != nil {
		ts.cancel()
	}
}

// ID returns the session ID.
func (ts *TerminalSession) ID() string {
	return ts.id
}

// TerminalSessionManager - manages multiple concurrent sessions.

// TerminalSessionManager tracks all active terminal sessions for the process.
// It allows lookup by session ID, enforces per-user limits, and handles bulk
// cleanup on shutdown.
//
// HandleExec adds each session to it.
type TerminalSessionManager struct {
	// mu protects the sessions map.
	mu sync.RWMutex

	// sessions maps session IDs to active TerminalSession instances.
	sessions map[string]*TerminalSession

	// hub is the WebSocket hub (for metrics and connection lookup).
	hub *Hub

	// maxSessionsPerUser limits the number of concurrent terminals a single
	// user can open. 0 means unlimited.
	maxSessionsPerUser int

	// maxGlobalSessions limits the total number of concurrent terminal sessions
	// across all users. This provides a hard cap to prevent resource exhaustion
	// even when many users are active simultaneously. 0 means unlimited.
	// Configured via KUBEGLASS_MAX_GLOBAL_TERMINALS env var (default: 100).
	maxGlobalSessions int

	// logger is scoped to this component.
	logger zerolog.Logger
}

// NewTerminalSessionManager constructs a session manager.
func NewTerminalSessionManager(hub *Hub, maxPerUser, maxGlobal int) *TerminalSessionManager {
	return &TerminalSessionManager{
		sessions:           make(map[string]*TerminalSession),
		hub:                hub,
		maxSessionsPerUser: maxPerUser,
		maxGlobalSessions:  maxGlobal,
		logger:             log.With().Str("component", "terminal-mgr").Logger(),
	}
}

// Add registers a terminal session. Returns an error if the per-user session limit
// is exceeded. The limit is enforced per user, not globally - each user can have
// up to maxSessionsPerUser concurrent sessions.
func (m *TerminalSessionManager) Add(session *TerminalSession) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	// Enforce global session limit.
	if m.maxGlobalSessions > 0 && len(m.sessions) >= m.maxGlobalSessions {
		return fmt.Errorf("global terminal session limit (%d) reached", m.maxGlobalSessions)
	}

	// Enforce per-user session limit.
	if m.maxSessionsPerUser > 0 {
		userCount := 0
		for _, s := range m.sessions {
			if s.user == session.user {
				userCount++
			}
		}
		if userCount >= m.maxSessionsPerUser {
			return fmt.Errorf("user %q has reached the maximum terminal sessions (%d)", session.user, m.maxSessionsPerUser)
		}
	}

	m.sessions[session.id] = session
	m.logger.Info().
		Str("session_id", session.id).
		Str("user", session.user).
		Int("active", len(m.sessions)).
		Msg("Terminal session added")
	return nil
}

// Remove deregisters and closes a terminal session. Idempotent.
func (m *TerminalSessionManager) Remove(sessionID string) {
	m.mu.Lock()
	session, ok := m.sessions[sessionID]
	if ok {
		delete(m.sessions, sessionID)
	}
	m.mu.Unlock()

	if ok {
		session.Close()
		m.logger.Info().
			Str("session_id", sessionID).
			Msg("Terminal session removed")
	}
}

// Get returns a terminal session by ID, or nil if not found.
func (m *TerminalSessionManager) Get(sessionID string) *TerminalSession {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.sessions[sessionID]
}

// CloseAll terminates all active terminal sessions. Called during shutdown.
func (m *TerminalSessionManager) CloseAll() {
	m.mu.Lock()
	defer m.mu.Unlock()

	m.logger.Info().Int("count", len(m.sessions)).Msg("Closing all terminal sessions")
	for id, session := range m.sessions {
		session.Close()
		delete(m.sessions, id)
	}
}

// ActiveCount returns the number of open terminal sessions.
func (m *TerminalSessionManager) ActiveCount() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.sessions)
}
