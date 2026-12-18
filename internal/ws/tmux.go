// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// When KUBEGLASS_ENABLE_TMUX=true, local shell sessions are wrapped in tmux,
// so sessions persist across WebSocket reconnections. If the user's
// browser disconnects, the shell process continues running inside tmux, and
// a subsequent connection can re-attach to the same session.
//
// The TmuxManager is deliberately stateless - it shells out to the tmux binary
// for every operation. This avoids stale state and works correctly even if tmux
// sessions are manipulated externally.
package ws

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/rs/zerolog/log"
)

// tmuxCmdTimeout is the maximum time any single tmux command is allowed to run.
const tmuxCmdTimeout = 10 * time.Second

// TmuxSessionInfo - metadata about an active tmux session.

// TmuxSessionInfo holds metadata about a single tmux session, as reported by
// `tmux list-sessions`.
type TmuxSessionInfo struct {
	// Name is the tmux session name.
	Name string `json:"name"`

	// Created is when the tmux session was created.
	Created time.Time `json:"created"`

	// Windows is the number of windows in the session.
	Windows int `json:"windows"`

	// Attached indicates whether a client is currently attached.
	Attached bool `json:"attached"`
}

// TmuxManager - manages tmux sessions for local shell integration.

// TmuxManager wraps tmux operations: create, attach, list, and kill
// sessions. It is used by HandleLocalShell to optionally wrap shell sessions
// in tmux for persistence across reconnections.
//
// All operations shell out to the tmux binary. The manager is safe for
// concurrent use (each method invocation is independent).
type TmuxManager struct {
	// tmuxPath is the absolute path to the tmux binary.
	tmuxPath string
}

// NewTmuxManager allocates and configures a TmuxManager. Returns an error if tmux is not
// installed or not found in $PATH.
func NewTmuxManager() (*TmuxManager, error) {
	path, err := exec.LookPath("tmux")
	if err != nil {
		return nil, fmt.Errorf("tmux not found in PATH: %w", err)
	}
	return &TmuxManager{tmuxPath: path}, nil
}

// IsTmuxAvailable checks whether tmux is installed and accessible. This is a
// convenience function for feature-gating: call it once at startup to decide
// whether to enable tmux integration.
func IsTmuxAvailable() bool {
	_, err := exec.LookPath("tmux")
	return err == nil
}

// tmuxSessionName is the tmux session a local shell runs in: the same one
// each time the browser connects for the same terminal tab (tab, the tab's
// id, which the page keeps across reloads), so a reload or a dropped
// connection finds the shell as it was. Without a tab id, the user's one
// shell. The user's name comes from the server, so nobody reaches another
// user's sessions by naming a tab; a hash of it keeps names that only
// differ in characters tmux can't take apart.
func tmuxSessionName(user, tab string) string {
	sum := sha256.Sum256([]byte(user))
	if tab = tmuxSafe(tab); tab == "" {
		tab = "shell"
	}
	name := "kg-" + tmuxSafe(user) + "-" + hex.EncodeToString(sum[:4]) + "-" + tab
	if len(name) > maxTmuxSessionNameLen {
		name = name[:maxTmuxSessionNameLen]
	}
	return name
}

// tmuxSafe keeps the letters, digits, - and _ of s (at most 48), so it fits
// in a tmux session name and a shell command line.
func tmuxSafe(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case b.Len() >= 48:
			return b.String()
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	return b.String()
}

// FindOrCreateSession checks if a tmux session with the given name exists. If
// it does, the session name is returned. If not, a new detached session is
// created with the default shell and env (the server's environment if nil).
//
// The session name is sanitized to remove characters that tmux does not allow
// (periods and colons are replaced with hyphens).
func (tm *TmuxManager) FindOrCreateSession(sessionName string, env []string) (string, error) {
	// Sanitize the session name for tmux compatibility.
	name := sanitizeTmuxSessionName(sessionName)

	if tm.sessionExists(name) {
		log.Debug().Str("session", name).Msg("Tmux session already exists")
		return name, nil
	}

	cmdCtx, cmdCancel := context.WithTimeout(context.Background(), tmuxCmdTimeout)
	defer cmdCancel()
	cmd := exec.CommandContext(cmdCtx, tm.tmuxPath, "new-session", "-d", "-s", name)
	cmd.Env = env
	if cmd.Env == nil {
		cmd.Env = os.Environ()
	}

	if output, err := cmd.CombinedOutput(); err != nil {
		return "", fmt.Errorf("failed to create tmux session %q: %w (output: %s)", name, err, strings.TrimSpace(string(output)))
	}

	log.Info().Str("session", name).Msg("Created new tmux session")
	return name, nil
}

// AttachSession writes tmux attach commands to the given PTY file descriptor,
// effectively attaching the PTY to an existing tmux session. This is used to
// bridge a WebSocket-backed PTY into a tmux session.
//
// The approach: instead of running `tmux attach` as a subprocess (which would
// create a nested process tree), we write the attach command directly to the
// PTY's stdin so the shell running in the PTY attaches to tmux.
func (tm *TmuxManager) AttachSession(sessionName string, ptmx *os.File) error {
	name := sanitizeTmuxSessionName(sessionName)

	if !tm.sessionExists(name) {
		return fmt.Errorf("tmux session %q does not exist", name)
	}

	// Write the attach command to the PTY stdin.
	attachCmd := fmt.Sprintf("%s attach-session -t %s\n", tm.tmuxPath, name)
	if _, err := ptmx.WriteString(attachCmd); err != nil {
		return fmt.Errorf("failed to write tmux attach command to PTY: %w", err)
	}

	log.Debug().Str("session", name).Msg("Attached PTY to tmux session")
	return nil
}

// ListSessions returns metadata about all active tmux sessions.
//
// The output is parsed from `tmux list-sessions -F` with a custom format string.
// If tmux reports "no server running" (no sessions), an empty slice is returned.
func (tm *TmuxManager) ListSessions() ([]TmuxSessionInfo, error) {
	// Format: name|created_epoch|windows|attached_flag
	format := "#{session_name}|#{session_created}|#{session_windows}|#{session_attached}"
	cmdCtx, cmdCancel := context.WithTimeout(context.Background(), tmuxCmdTimeout)
	defer cmdCancel()
	cmd := exec.CommandContext(cmdCtx, tm.tmuxPath, "list-sessions", "-F", format)
	output, err := cmd.CombinedOutput()
	if err != nil {
		outStr := strings.TrimSpace(string(output))
		// "no server running" means there are zero sessions - not an error.
		if strings.Contains(outStr, "no server running") || strings.Contains(outStr, "no sessions") {
			return []TmuxSessionInfo{}, nil
		}
		return nil, fmt.Errorf("tmux list-sessions failed: %w (output: %s)", err, outStr)
	}

	var sessions []TmuxSessionInfo
	for _, line := range strings.Split(strings.TrimSpace(string(output)), "\n") {
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "|", 4)
		if len(parts) != 4 {
			continue // skip malformed lines
		}

		info := TmuxSessionInfo{
			Name: parts[0],
		}

		// Parse created timestamp (Unix epoch).
		if epoch, err := strconv.ParseInt(parts[1], 10, 64); err == nil {
			info.Created = time.Unix(epoch, 0)
		}

		// Parse window count.
		if w, err := strconv.Atoi(parts[2]); err == nil {
			info.Windows = w
		}

		// Parse attached flag ("1" = attached).
		info.Attached = parts[3] == "1"

		sessions = append(sessions, info)
	}

	if sessions == nil {
		sessions = []TmuxSessionInfo{}
	}

	return sessions, nil
}

// KillSession destroys a tmux session by name. Returns nil if the session
// does not exist (idempotent).
func (tm *TmuxManager) KillSession(sessionName string) error {
	name := sanitizeTmuxSessionName(sessionName)

	cmdCtx, cmdCancel := context.WithTimeout(context.Background(), tmuxCmdTimeout)
	defer cmdCancel()
	cmd := exec.CommandContext(cmdCtx, tm.tmuxPath, "kill-session", "-t", name)
	output, err := cmd.CombinedOutput()
	if err != nil {
		outStr := strings.TrimSpace(string(output))
		// A missing session is not an error - it may have already exited. tmux 3
		// says "can't find session", older versions "session not found".
		if strings.Contains(outStr, "can't find session") || strings.Contains(outStr, "session not found") ||
			strings.Contains(outStr, "no server running") {
			return nil
		}
		return fmt.Errorf("failed to kill tmux session %q: %w (output: %s)", name, err, outStr)
	}

	log.Info().Str("session", name).Msg("Killed tmux session")
	return nil
}

// Internal helpers.

// sessionExists checks whether a tmux session with the given name is currently
// running by calling `tmux has-session`.
func (tm *TmuxManager) sessionExists(name string) bool {
	cmdCtx, cmdCancel := context.WithTimeout(context.Background(), tmuxCmdTimeout)
	defer cmdCancel()
	cmd := exec.CommandContext(cmdCtx, tm.tmuxPath, "has-session", "-t", name)
	return cmd.Run() == nil
}

// maxTmuxSessionNameLen bounds tmux session names to prevent overly long
// arguments to exec.Command. 128 chars is well within tmux's own limits.
const maxTmuxSessionNameLen = 128

// sanitizeTmuxSessionName replaces characters that are invalid in tmux session
// names (periods and colons) with hyphens.
func sanitizeTmuxSessionName(name string) string {
	name = strings.ReplaceAll(name, ".", "-")
	name = strings.ReplaceAll(name, ":", "-")
	if len(name) > maxTmuxSessionNameLen {
		name = name[:maxTmuxSessionNameLen]
	}
	return name
}
