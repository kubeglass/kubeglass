// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Configuration defaults for log streaming.

const (
	// defaultReconnectDelay is the initial backoff before retrying a broken
	// log stream. Exponential backoff doubles this up to maxReconnectDelay.
	defaultReconnectDelay = 1 * time.Second

	// maxReconnectDelay caps the exponential backoff for stream reconnection.
	maxReconnectDelay = 30 * time.Second

	// maxReconnectAttempts limits how many times we retry before giving up.
	// After this many failures, the user is notified and the stream stops.
	maxReconnectAttempts = 10

	// maxLineSize is the most of one log line a stream sends: 256 KiB, enough
	// for nearly every line, verbose JSON included. A longer one (a JSON dump,
	// a minified payload, binary data) is cut there, and the entry says so
	// (LogEntry.Cut); the stream goes on with the next line.
	maxLineSize = 256 * 1024 // 256 KiB

	// logReadBufSize is the read buffer of a pod's log stream. Lines longer
	// than it are read in pieces of this size.
	logReadBufSize = 64 * 1024 // 64 KiB

	// maxHistoryBytes bounds the earlier lines a stream sends: those written
	// before it opened, which come at once (the tail asked for, up to
	// maxLogTailLines lines, or everything since a time), and all of a
	// stream that doesn't follow. Without it one request for a whole log of
	// long lines could send gigabytes to a browser that keeps only its last
	// few thousand. Lines written while a stream follows don't count: they
	// come as fast as the container writes them, and the browser's buffer
	// keeps a bounded number.
	maxHistoryBytes int64 = 50 * 1024 * 1024 // 50 MiB

	// maxLogStreamLifetime caps how long a log streaming session can run.
	// Mirrors the terminal session lifetime limit (8 hours). Long-abandoned
	// sessions are closed to free server resources.
	maxLogStreamLifetime = 8 * time.Hour
)

// LogLevel - detected log severity for frontend color coding.

// LogLevel represents the detected severity of a log line.
type LogLevel string

const (
	// LogLevelError represents error-level log severity (ERROR, FATAL, PANIC).
	LogLevelError LogLevel = "ERROR"
	// LogLevelWarn represents warning-level log severity.
	LogLevelWarn LogLevel = "WARN"
	// LogLevelInfo represents informational log severity.
	LogLevelInfo LogLevel = "INFO"
	// LogLevelDebug represents debug/trace log severity.
	LogLevelDebug LogLevel = "DEBUG"
	// LogLevelUnknown represents an undetectable log severity.
	LogLevelUnknown LogLevel = "UNKNOWN"
)

// klogPattern matches klog-style log prefixes: a single severity letter
// (E=error, W=warning, I=info, D=debug, F=fatal) followed by a 4-digit
// date (MMDD) and whitespace. Examples:
//
//	E0301 10:30:00.000000 ...
//	W0115 ...
//	I0220 15:04:05.123456 ...
//
// This is compiled once at package init via [regexp.MustCompile] and reused
// across all calls to [detectUnstructuredLogLevel], avoiding per-call regex
// compilation overhead.
var klogPattern = regexp.MustCompile(`^[EWIDF]\d{4}\s`)

// LogEntry - a single parsed log line.

// LogEntry represents a single log line with metadata extracted by the streamer.
// This is serialized as the Payload of a Message with Type "log_stream".
type LogEntry struct {
	Timestamp time.Time `json:"timestamp,omitempty"`

	// Line is the raw log text.
	Line string `json:"line"`

	// Level is the detected log severity (best-effort heuristic).
	Level LogLevel `json:"level"`

	// IsJSON indicates whether the line was detected as structured JSON.
	IsJSON bool `json:"isJSON"`

	// Structured holds the parsed JSON fields if IsJSON is true.
	// This allows the frontend to render individual fields in a table view.
	Structured map[string]any `json:"structured,omitempty"`

	// PodName identifies which pod produced this line (critical in multi-pod mode).
	PodName string `json:"podName"`

	// ContainerName identifies the container within the pod.
	ContainerName string `json:"containerName"`

	// SequenceNum is a monotonically increasing counter per-stream. The frontend
	// can use this to detect dropped lines and maintain ordering.
	SequenceNum int64 `json:"seq"`

	// Cut is set for a line longer than maxLineSize, which Line holds the
	// start of.
	Cut *LineCut `json:"cut,omitempty"`
}

// LineCut says how much of a long line a LogEntry holds.
type LineCut struct {
	// Kept is the length of the entry's Line in bytes.
	Kept int `json:"kept"`
	// Full is the length of the line the container wrote.
	Full int `json:"full"`
}

// Codes of the stream notes (sendStreamError) the UI words itself.
const (
	// logNoteHistoryCapped: a stream that doesn't follow stopped after
	// maxHistoryBytes.
	logNoteHistoryCapped = "history_capped"
	// logNoteHistoryCut: a follow stream left out the rest of the earlier
	// lines after maxHistoryBytes and goes on with the new ones.
	logNoteHistoryCut = "history_cut"
	// logNoteClusterDown: the stream broke and waits for its cluster's
	// health check to pass before it reconnects.
	logNoteClusterDown = "cluster_unreachable"
	// logNoteClusterBack: a stream that sent logNoteClusterDown is open
	// again, which takes that note back.
	logNoteClusterBack = "cluster_reachable"
)

// LogStreamConfig - parameters for a log streaming session.

// LogStreamConfig holds the parameters for a log stream subscription.
type LogStreamConfig struct {
	Namespace string

	// PodName is the name of the pod. For multi-pod streaming, multiple
	// LogStreamConfigs are created (one per pod).
	PodName string

	// ContainerName specifies which container's logs to stream. Empty means
	// the first container (Kubernetes default).
	ContainerName string

	// Follow turns on "tail -f" behavior - the stream stays open and delivers
	// new log lines as they are written.
	Follow bool

	// TailLines limits the initial output to the last N lines of the log.
	// nil means "return all available lines".
	TailLines *int64

	// SinceTime filters logs to only include entries after this timestamp.
	// nil means no time filter. Updated on reconnect to avoid duplicate lines.
	SinceTime *time.Time

	// Previous requests the logs from the previously terminated container instance.
	// Useful for debugging crash loops.
	Previous bool
}

// LogStreamer - streams logs from pods to WebSocket connections.

// LogStreamer manages one or more log streams from Kubernetes pods and delivers
// log lines to a WebSocket connection.
//
//   - Each pod/container pair gets its own goroutine (streamSinglePod).
//   - All goroutines fan-in to the same WebSocket (serialized by writeMu).
//   - Lines are parsed for JSON structure and log level.
//   - A ring buffer retains recent lines for new-connection replay.
//   - If the WebSocket is slow, we keep streaming but may drop messages
//     (the ring buffer always receives all lines).
type LogStreamer struct {
	// id uniquely identifies this log streaming session.
	id string

	// conn is the WebSocket connection to the browser.
	conn *websocket.Conn

	// hub is referenced for metrics.
	hub *Hub

	// clientset gives access to the Kubernetes API for reading pod logs.
	clientset kubernetes.Interface

	// configs lists the pod/container log stream configurations.
	configs []LogStreamConfig

	// seqNum is a global sequence counter for ordering across all streams.
	seqNum int64

	// cancel terminates all stream goroutines.
	cancel context.CancelFunc

	// wg tracks active streaming goroutines for graceful shutdown.
	wg sync.WaitGroup

	// doneCh is closed when the streamer is fully shut down.
	doneCh chan struct{}

	// closed prevents double-close.
	closed int32

	// writeMu serializes writes to the WebSocket.
	writeMu sync.Mutex

	// logger is scoped to this streamer instance.
	logger zerolog.Logger

	// circuitBreaker is the health signal of the pods' cluster
	// (KubeManager.CircuitBreakerFor), or nil. When set, the streamer
	// waits for recovery instead of burning through retry attempts when
	// that API server is unhealthy.
	circuitBreaker *k8s.CircuitBreaker

	// historyLimit is maxHistoryBytes, unless a test lowers it.
	historyLimit int64
}

// NewLogStreamer sets up log streaming from the given pod/container
// combinations over the provided WebSocket connection.
func NewLogStreamer(
	id string,
	conn *websocket.Conn,
	hub *Hub,
	clientset kubernetes.Interface,
	configs []LogStreamConfig,
	cb *k8s.CircuitBreaker,
) *LogStreamer {
	return &LogStreamer{
		id:             id,
		conn:           conn,
		hub:            hub,
		clientset:      clientset,
		configs:        configs,
		circuitBreaker: cb,
		historyLimit:   maxHistoryBytes,
		doneCh:         make(chan struct{}),
		logger: log.With().
			Str("component", "log-streamer").
			Str("stream_id", id).
			Logger(),
	}
}

// Start - begins streaming logs.

// Start initiates log streaming for all configured pod/container pairs.
//
// It first replays any buffered history to the new connection, then starts
// one goroutine per pod/container pair. Each goroutine independently handles
// reconnection on stream failure.
//
// Returns immediately; use Stop() or wait on Done() for shutdown.
func (ls *LogStreamer) Start(ctx context.Context) {
	// Guard against double-start: if the streamer was already started or stopped,
	// a second Start call would overwrite the cancel func and leak goroutines.
	if ls.cancel != nil {
		ls.logger.Warn().Msg("Start called on an already-started streamer - ignoring")
		return
	}
	if atomic.LoadInt32(&ls.closed) != 0 {
		ls.logger.Warn().Msg("Start called on a stopped streamer - ignoring")
		return
	}

	ctx, ls.cancel = context.WithCancel(ctx)

	// Enforce a maximum lifetime for the streaming session. This prevents
	// abandoned browser tabs from holding server resources indefinitely.
	lifetimeCtx, lifetimeCancel := context.WithTimeout(ctx, maxLogStreamLifetime)
	ctx = lifetimeCtx
	// Wrap the original cancel so Stop() also releases the timeout context.
	origCancel := ls.cancel
	ls.cancel = func() {
		lifetimeCancel()
		origCancel()
	}

	ls.logger.Info().
		Int("streams", len(ls.configs)).
		Dur("maxLifetime", maxLogStreamLifetime).
		Msg("Starting log streaming")

	// Launch one streaming goroutine per pod/container configuration.
	// Each goroutine handles its own reconnection loop.
	for _, cfg := range ls.configs {
		ls.wg.Add(1)
		util.SafeGoNamed("log-stream-reconnect", func() { ls.streamWithReconnect(ctx, cfg) })
	}

	// Completion monitor: detects when all streaming goroutines have finished
	// (whether from context cancellation, natural stream end, or reconnect
	// exhaustion) and signals via doneCh by calling Stop(). This ensures
	// callers waiting on Done() are unblocked even if Stop() is not called
	// explicitly (e.g., when Follow=false and the pod terminates).
	util.SafeGoNamed("log-stream-completion-monitor", func() {
		ls.wg.Wait()
		ls.Stop()
	})
}

// streamWithReconnect - resilient single-pod streaming with auto-reconnect.

// streamWithReconnect wraps streamSinglePod with automatic reconnection logic.
// On stream failure, it waits with exponential backoff before retrying.
//
// Reconnection strategy:
//  1. On failure, wait (exponential backoff, starting at 1s, capped at 30s).
//  2. On retry, update SinceTime to the last-seen log timestamp to avoid duplicates.
//  3. After maxReconnectAttempts, give up and notify the client.
func (ls *LogStreamer) streamWithReconnect(ctx context.Context, cfg LogStreamConfig) {
	defer ls.wg.Done()

	delay := defaultReconnectDelay
	attempts := 0
	var lastTimestamp time.Time // Track the last log timestamp for smooth reconnect.
	// The view was told the stream waits for its cluster; the stream
	// opening again takes that back, even if the pod writes nothing.
	waitedForCluster := false
	opened := func() {
		if waitedForCluster {
			waitedForCluster = false
			ls.sendStreamNote(cfg.PodName, cfg.ContainerName, logNoteClusterBack, "The cluster answers again")
		}
	}

	for {
		select {
		case <-ctx.Done():
			ls.logger.Debug().
				Str("pod", cfg.PodName).
				Msg("Stream context canceled - stopping reconnect loop")
			return
		default:
		}

		// On reconnect, use the last-seen timestamp to avoid duplicate lines.
		if !lastTimestamp.IsZero() {
			// Add a tiny offset to avoid re-reading the exact same line.
			ts := lastTimestamp.Add(1 * time.Millisecond)
			cfg.SinceTime = &ts
		}

		ts, err := ls.streamSinglePod(ctx, cfg, opened)
		if err == nil {
			// Stream ended cleanly (e.g., pod terminated and Follow was false).
			ls.logger.Info().
				Str("pod", cfg.PodName).
				Msg("Log stream ended normally")
			return
		}

		// Update last timestamp for resumption.
		if !ts.IsZero() {
			lastTimestamp = ts
		}

		// Context was canceled - don't retry.
		if ctx.Err() != nil {
			return
		}

		// Check for non-retriable errors (pod deleted, container completed, etc.).
		// Retrying these conditions is futile and produces confusing error messages.
		if isNonRetriableLogError(err) {
			ls.logger.Info().
				Err(err).
				Str("pod", cfg.PodName).
				Msg("Non-retriable log stream error - stopping reconnect")
			ls.sendStreamError(cfg.PodName, cfg.ContainerName,
				fmt.Sprintf("Log stream stopped (non-retriable): %v", err))
			return
		}

		attempts++
		if attempts > maxReconnectAttempts {
			ls.logger.Error().
				Str("pod", cfg.PodName).
				Int("attempts", attempts).
				Msg("Max reconnect attempts reached - giving up")
			ls.sendStreamError(cfg.PodName, cfg.ContainerName,
				fmt.Sprintf("Log stream failed after %d reconnect attempts", attempts))
			return
		}

		ls.logger.Warn().
			Err(err).
			Str("pod", cfg.PodName).
			Int("attempt", attempts).
			Dur("delay", delay).
			Msg("Log stream broke - reconnecting")

		// Wait with exponential backoff. If the circuit breaker indicates
		// the API server is down, wait for recovery instead of burning
		// retries, and say so: the view would stop without a word.
		if ls.circuitBreaker != nil && !ls.circuitBreaker.IsHealthy() {
			ls.logger.Info().
				Str("pod", cfg.PodName).
				Msg("Circuit breaker open - waiting for API server recovery before retry")
			ls.sendStreamNote(cfg.PodName, cfg.ContainerName, logNoteClusterDown,
				"Waiting for the cluster to answer before reconnecting")
			waitedForCluster = true
			select {
			case <-ctx.Done():
				return
			case <-ls.circuitBreaker.WaitForRecovery():
				delay = defaultReconnectDelay // Reset backoff after recovery.
				attempts = 0
				continue
			}
		}

		// Wait with exponential backoff.
		select {
		case <-ctx.Done():
			return
		case <-time.After(util.Jitter(delay)):
		}

		// Double the delay for exponential backoff, capped at max. The wait above adds jitter.
		delay *= 2
		if delay > maxReconnectDelay {
			delay = maxReconnectDelay
		}
	}
}

// isNonRetriableLogError checks whether a log streaming error indicates a
// permanent condition that will not resolve with retries. For these errors,
// the streamer should stop retrying and notify the client instead of burning
// through reconnect attempts.
func isNonRetriableLogError(err error) bool {
	if err == nil {
		return false
	}
	// Permissions don't change between attempts; telling the user at once
	// beats ten silent retries.
	if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
		return true
	}
	msg := err.Error()
	return strings.Contains(msg, "not found") ||
		strings.Contains(msg, "is terminated") ||
		strings.Contains(msg, "is not valid for pod") ||
		strings.Contains(msg, "container completed") ||
		strings.Contains(msg, "ContainerCreating") ||
		strings.Contains(msg, "is waiting to start")
}

// streamSinglePod - reads log lines from one pod/container.

// streamSinglePod opens a log stream for a single pod/container and reads
// lines until the stream ends or the context is canceled. opened is
// called once the stream is open, before its first line.
//
// Returns the timestamp of the last-read log line (for reconnection) and
// any error encountered. A nil error means the stream ended cleanly.
func (ls *LogStreamer) streamSinglePod(ctx context.Context, cfg LogStreamConfig, opened func()) (time.Time, error) {
	var lastTimestamp time.Time

	// Build the PodLogOptions from the configuration.
	opts := &corev1.PodLogOptions{
		Container:  cfg.ContainerName,
		Follow:     cfg.Follow,
		Previous:   cfg.Previous,
		Timestamps: true, // Always request timestamps for ordering and reconnection.
	}

	if cfg.TailLines != nil {
		opts.TailLines = cfg.TailLines
	}

	if cfg.SinceTime != nil {
		sinceTime := metav1.NewTime(*cfg.SinceTime)
		opts.SinceTime = &sinceTime
	}

	ls.logger.Debug().
		Str("pod", cfg.PodName).
		Str("container", cfg.ContainerName).
		Bool("follow", cfg.Follow).
		Msg("Opening log stream")

	// Request the log stream from the Kubernetes API.
	stream, err := ls.clientset.CoreV1().
		Pods(cfg.Namespace).
		GetLogs(cfg.PodName, opts).
		Stream(ctx)
	if err != nil {
		return lastTimestamp, fmt.Errorf("failed to open log stream for pod %s/%s: %w",
			cfg.Namespace, cfg.PodName, err)
	}
	defer func() {
		_ = stream.Close()
	}()
	opened()

	// Lines written from now on are new; the ones before are the stream's
	// earlier lines, which maxHistoryBytes bounds.
	openedAt := time.Now()
	reader := newLogLineReader(stream, maxLineSize)
	var historyBytes int64
	historyCut := false

	for first := true; ; first = false {
		raw, full, err := reader.next()
		if err != nil && full == 0 {
			if ctx.Err() != nil || errors.Is(err, io.EOF) {
				// Stream ended cleanly (pod terminated or Follow was false), or
				// the context was canceled.
				return lastTimestamp, nil
			}
			return lastTimestamp, fmt.Errorf("reading the log of pod %s/%s: %w", cfg.Namespace, cfg.PodName, err)
		}
		select {
		case <-ctx.Done():
			return lastTimestamp, nil
		default:
		}

		line := string(raw)
		if first && k8s.UnretrievableLogs(line) {
			continue // the kubelet's note that the log is gone, not a line of it
		}

		written, _, stamped := splitLogTimestamp(line)
		if !cfg.Follow || (stamped && written.Before(openedAt)) {
			historyBytes += int64(full)
			if historyBytes > ls.historyLimit {
				if !cfg.Follow {
					ls.logger.Info().Str("pod", cfg.PodName).Str("container", cfg.ContainerName).
						Int64("limit", ls.historyLimit).Msg("Log read stopped at the history limit")
					ls.sendStreamNote(cfg.PodName, cfg.ContainerName, logNoteHistoryCapped,
						"Log stream closed: data volume limit reached (50 MiB)")
					return lastTimestamp, nil
				}
				if !historyCut {
					historyCut = true
					ls.logger.Info().Str("pod", cfg.PodName).Str("container", cfg.ContainerName).
						Int64("limit", ls.historyLimit).Msg("Earlier log lines past the history limit left out; following new ones")
					ls.sendStreamNote(cfg.PodName, cfg.ContainerName, logNoteHistoryCut,
						"Earlier lines past 50 MiB left out; following new lines")
				}
				if err != nil {
					return lastTimestamp, nil
				}
				continue
			}
		}

		entry := ls.parseLine(line, cfg.PodName, cfg.ContainerName)
		if full > len(raw) {
			// The kubelet's timestamp is the start of the line it read.
			prefix := len(line) - len(entry.Line)
			entry.Cut = &LineCut{Kept: len(entry.Line), Full: full - prefix}
		}

		// Track the timestamp for reconnection.
		if !entry.Timestamp.IsZero() {
			lastTimestamp = entry.Timestamp
		}

		// Assign a global sequence number.
		entry.SequenceNum = atomic.AddInt64(&ls.seqNum, 1)

		// Send to the WebSocket.
		ls.sendLogEntry(entry)

		if err != nil {
			// The last line, without a newline.
			if ctx.Err() != nil || errors.Is(err, io.EOF) {
				return lastTimestamp, nil
			}
			return lastTimestamp, fmt.Errorf("reading the log of pod %s/%s: %w", cfg.Namespace, cfg.PodName, err)
		}
	}
}

// logLineReader reads a log stream line by line. A line longer than limit
// comes back cut to its first limit bytes, ending on a whole UTF-8
// character; the rest of it is read and dropped, so one long line doesn't
// end the stream as bufio.Scanner's ErrTooLong would.
type logLineReader struct {
	r     *bufio.Reader
	limit int
	buf   []byte
}

func newLogLineReader(r io.Reader, limit int) *logLineReader {
	return &logLineReader{r: bufio.NewReaderSize(r, logReadBufSize), limit: limit}
}

// next returns the next line without its line ending, and its full length
// in bytes, which is more than len(line) for a cut one. The line is valid
// until the next call. At the end of the stream it returns the last line,
// if it had no newline, with the error (io.EOF).
func (lr *logLineReader) next() (line []byte, full int, err error) {
	lr.buf = lr.buf[:0]
	for {
		frag, readErr := lr.r.ReadSlice('\n')
		if readErr == nil {
			frag = frag[:len(frag)-1] // the newline
		}
		full += len(frag)
		// One byte past the limit tells a cut line from one that fits.
		if room := lr.limit + 1 - len(lr.buf); room > 0 {
			lr.buf = append(lr.buf, frag[:min(len(frag), room)]...)
		}
		if errors.Is(readErr, bufio.ErrBufferFull) {
			continue
		}
		err = readErr
		break
	}
	line = lr.buf
	if full == len(line) && len(line) > 0 && line[len(line)-1] == '\r' {
		line, full = line[:len(line)-1], full-1 // a CRLF line ending
	}
	if full > lr.limit {
		cut := lr.limit
		for i := 0; i < utf8.UTFMax && cut > 0 && !utf8.RuneStart(line[cut]); i++ {
			cut--
		}
		line = line[:cut]
	}
	return line, full, err
}

// parseLine - extracts structure and log level from a raw line.

// parseLine attempts to detect JSON structure and log level in a raw log line.
//
// Kubernetes log API with Timestamps=true prepends a timestamp:
//
//	"2026-03-01T10:30:00.123456789Z <actual log line>"
//
// We detect and strip this prefix, then check the remaining line for JSON
// structure and log level indicators.
func (ls *LogStreamer) parseLine(line, podName, containerName string) LogEntry {
	entry := LogEntry{
		Line:          line,
		Level:         LogLevelUnknown,
		PodName:       podName,
		ContainerName: containerName,
		Timestamp:     time.Now(), // Fallback; overridden if we can parse from log.
	}

	// The Kubernetes-prepended timestamp travels in Timestamp; the line is
	// what the container wrote.
	actualLine := line
	if t, rest, ok := splitLogTimestamp(line); ok {
		entry.Timestamp = t
		actualLine = rest
		entry.Line = actualLine
	}

	// try JSON parsing.
	// Many modern applications (zerolog, zap, logrus, slog) produce structured JSON.
	trimmed := strings.TrimSpace(actualLine)
	if len(trimmed) > 0 && trimmed[0] == '{' {
		var structured map[string]any
		if err := json.Unmarshal([]byte(trimmed), &structured); err == nil {
			entry.IsJSON = true
			entry.Structured = structured

			// Extract the log level from well-known JSON fields.
			entry.Level = extractJSONLogLevel(structured)

			// Try to extract a timestamp from JSON fields (overrides API timestamp).
			if ts := extractJSONTimestamp(structured); !ts.IsZero() {
				entry.Timestamp = ts
			}

			return entry
		}
	}

	// heuristic level detection for unstructured logs.
	// Check for patterns: [ERROR], level=error, ERROR:, klog E0101, etc.
	entry.Level = detectUnstructuredLogLevel(actualLine)

	return entry
}

// splitLogTimestamp splits the timestamp the Kubernetes log API puts in
// front of each line (Timestamps: true) from the line:
//
//	"2026-03-01T10:30:00.123456789Z <rest of line>"
//
// The kubelet writes it as RFC3339Nano, which drops a fraction's trailing
// zeros, so it is 20 bytes (2026-03-01T10:30:00Z) to 35 (nine fraction
// digits and an offset).
func splitLogTimestamp(line string) (time.Time, string, bool) {
	if len(line) < 21 || line[0] < '0' || line[0] > '9' {
		return time.Time{}, line, false
	}
	spaceIdx := strings.IndexByte(line, ' ')
	if spaceIdx < 20 || spaceIdx > 35 {
		return time.Time{}, line, false
	}
	t, err := time.Parse(time.RFC3339Nano, line[:spaceIdx])
	if err != nil {
		return time.Time{}, line, false
	}
	return t, line[spaceIdx+1:], true
}

// extractJSONLogLevel checks well-known JSON field names for a log level.
// Returns LogLevelUnknown if no recognizable level is found.
//
// Supported field names (covering zerolog, zap, logrus, slog, bunyan):
//
//	level, severity, lvl, loglevel, log.level
func extractJSONLogLevel(fields map[string]any) LogLevel {
	levelKeys := []string{"level", "severity", "lvl", "loglevel", "log.level"}

	for _, key := range levelKeys {
		if val, ok := fields[key]; ok {
			if str, ok := val.(string); ok {
				return normalizeLogLevel(str)
			}
			// Some loggers use numeric levels (e.g., bunyan: 50=error).
			if num, ok := val.(float64); ok {
				return numericToLogLevel(num)
			}
		}
	}
	return LogLevelUnknown
}

// numericToLogLevel converts a numeric log level (bunyan-style) to a LogLevel.
// Bunyan levels: 10=trace, 20=debug, 30=info, 40=warn, 50=error, 60=fatal.
func numericToLogLevel(n float64) LogLevel {
	switch {
	case n >= 50:
		return LogLevelError
	case n >= 40:
		return LogLevelWarn
	case n >= 30:
		return LogLevelInfo
	case n >= 10:
		return LogLevelDebug
	default:
		return LogLevelUnknown
	}
}

// extractJSONTimestamp checks well-known JSON field names for a timestamp.
// Supports RFC3339, RFC3339Nano, ISO 8601, and Unix epoch (seconds/milliseconds).
func extractJSONTimestamp(fields map[string]any) time.Time {
	timeKeys := []string{"time", "timestamp", "ts", "@timestamp", "datetime", "t"}

	for _, key := range timeKeys {
		if val, ok := fields[key]; ok {
			switch v := val.(type) {
			case string:
				// Try common time formats in order of likelihood.
				for _, layout := range []string{
					time.RFC3339Nano,
					time.RFC3339,
					"2006-01-02T15:04:05Z",
					"2006-01-02T15:04:05.000Z",
					"2006-01-02 15:04:05",
					"2006-01-02 15:04:05.000",
				} {
					if t, err := time.Parse(layout, v); err == nil {
						return t
					}
				}
			case float64:
				// Unix timestamp - detect seconds vs milliseconds vs nanoseconds.
				switch {
				case v > 1e18:
					// Nanoseconds.
					return time.Unix(0, int64(v))
				case v > 1e15:
					// Microseconds.
					return time.Unix(0, int64(v)*int64(time.Microsecond))
				case v > 1e12:
					// Milliseconds.
					return time.Unix(0, int64(v)*int64(time.Millisecond))
				default:
					// Seconds.
					return time.Unix(int64(v), 0)
				}
			}
		}
	}
	return time.Time{}
}

// detectUnstructuredLogLevel scans a raw log line for level indicators.
// This is a best-effort heuristic - not all log formats can be reliably parsed.
func detectUnstructuredLogLevel(line string) LogLevel {
	// Fast path: check for klog-style prefix using the pre-compiled regex.
	// This avoids false positives from strings.Contains (e.g., "Every" matching "E").
	if klogPattern.MatchString(line) {
		switch line[0] {
		case 'E', 'F':
			return LogLevelError
		case 'W':
			return LogLevelWarn
		case 'I':
			return LogLevelInfo
		case 'D':
			return LogLevelDebug
		}
	}

	upper := strings.ToUpper(line)

	switch {
	case strings.Contains(upper, "ERROR") ||
		strings.Contains(upper, "FATAL") ||
		strings.Contains(upper, "PANIC"):
		return LogLevelError

	case strings.Contains(upper, "WARN"):
		return LogLevelWarn

	case strings.Contains(upper, "INFO"):
		return LogLevelInfo

	case strings.Contains(upper, "DEBUG") ||
		strings.Contains(upper, "TRACE"):
		return LogLevelDebug

	default:
		return LogLevelUnknown
	}
}

// normalizeLogLevel converts a string level value (from JSON logs) to a LogLevel.
func normalizeLogLevel(level string) LogLevel {
	switch strings.ToUpper(strings.TrimSpace(level)) {
	case "ERROR", "ERR", "FATAL", "PANIC", "CRITICAL", "CRIT":
		return LogLevelError
	case "WARN", "WARNING":
		return LogLevelWarn
	case "INFO", "INFORMATION", "NOTICE":
		return LogLevelInfo
	case "DEBUG", "TRACE", "VERBOSE":
		return LogLevelDebug
	default:
		return LogLevelUnknown
	}
}

// sendLogEntry - delivers a parsed log entry to the WebSocket.

// sendLogEntry marshals a LogEntry into a Message and sends it over the WebSocket.
// If the write fails (slow consumer or broken connection), the error is logged
// but does not stop the stream - the ring buffer still captures all lines.
func (ls *LogStreamer) sendLogEntry(entry LogEntry) {
	payload, err := json.Marshal(entry)
	if err != nil {
		ls.logger.Error().Err(err).Msg("Failed to marshal log entry")
		return
	}

	msg := Message{
		Type:      MessageTypeLogStream,
		SessionID: ls.id,
		Channel:   "logs:" + ls.id,
		Payload:   payload,
		Timestamp: time.Now(),
	}

	data, err := json.Marshal(msg)
	if err != nil {
		ls.logger.Error().Err(err).Msg("Failed to marshal log message envelope")
		return
	}

	// Write to the WebSocket under the write mutex.
	ls.writeMu.Lock()
	writeErr := ls.conn.WriteMessage(websocket.TextMessage, data)
	ls.writeMu.Unlock()

	if writeErr != nil {
		// Don't log every failed write - if the connection is down, we'll get
		// a flood. The reconnect loop or context cancellation handles it.
		ls.logger.Debug().Err(writeErr).Msg("Failed to send log entry to WebSocket")
	}
}

// sendStreamError sends an error message about a specific stream to the client.
func (ls *LogStreamer) sendStreamError(podName, containerName, errMsg string) {
	ls.sendStreamNote(podName, containerName, "", errMsg)
}

// sendStreamNote sends a note about a pod's stream: an error, or with a
// code (logNote*) one the UI words itself.
func (ls *LogStreamer) sendStreamNote(podName, containerName, code, errMsg string) {
	errorPayload := map[string]string{
		"pod":       podName,
		"container": containerName,
		"error":     errMsg,
	}
	if code != "" {
		errorPayload["code"] = code
	}
	payload, _ := json.Marshal(errorPayload)

	msg := Message{
		Type:      MessageTypeError,
		SessionID: ls.id,
		Channel:   "logs:" + ls.id,
		Payload:   payload,
		Timestamp: time.Now(),
	}

	data, err := json.Marshal(msg)
	if err != nil {
		ls.logger.Error().Err(err).Msg("Failed to marshal stream error message envelope")
		return
	}

	ls.writeMu.Lock()
	writeErr := ls.conn.WriteMessage(websocket.TextMessage, data)
	ls.writeMu.Unlock()

	if writeErr != nil {
		ls.logger.Debug().Err(writeErr).Msg("Failed to send stream error to WebSocket")
	}
}

// Stop - graceful shutdown.

// Stop terminates all streaming goroutines and releases resources.
// It blocks until all goroutines have exited. Idempotent - safe to call
// multiple times (second call is a no-op).
func (ls *LogStreamer) Stop() {
	if !atomic.CompareAndSwapInt32(&ls.closed, 0, 1) {
		return
	}

	ls.logger.Info().Msg("Stopping log streamer")

	// Cancel all streaming contexts.
	if ls.cancel != nil {
		ls.cancel()
	}

	// Wait for all streaming goroutines to finish.
	ls.wg.Wait()

	// Signal done.
	close(ls.doneCh)

	ls.logger.Info().Msg("Log streamer stopped")
}

// Done returns a channel that is closed when the streamer has fully exited.
func (ls *LogStreamer) Done() <-chan struct{} {
	return ls.doneCh
}
