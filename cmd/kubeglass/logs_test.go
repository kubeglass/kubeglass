// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/rs/zerolog"
)

// In quiet mode the terminal gets the lines meant for the person there,
// not every failed request: those go to the log file only.
func TestQuietLog_TerminalGetsOnlyLinesForThePerson(t *testing.T) {
	var console bytes.Buffer
	logs := &fileLog{}
	logger := quietLogger(&console, logs)

	logger.Error().Str("path", "/api/v1/dashboard/summary").Int("status", 502).Str("request_id", "abc").Msg("HTTP request")
	logger.Error().Str("component", "api").Str("resource", "pods").Msg("SelfSubjectAccessReview failed")
	toTerminal(logger.Warn()).Str("context", "colima").Msg("Cluster colima stopped answering")

	got := console.String()
	if strings.Contains(got, "HTTP request") || strings.Contains(got, "SelfSubjectAccessReview") {
		t.Errorf("the terminal got request errors:\n%s", got)
	}
	if !strings.Contains(got, "Cluster colima stopped answering") {
		t.Errorf("the terminal didn't get the line meant for it:\n%s", got)
	}
	if strings.Contains(got, "terminal=") {
		t.Errorf("the terminal shows the marker:\n%s", got)
	}
	if file := logs.buf.String(); !strings.Contains(file, "HTTP request") || !strings.Contains(file, "stopped answering") {
		t.Errorf("the log file is missing lines:\n%s", file)
	}
}

// The log file is rotated by size while KubeGlass runs, keeping the
// previous part as kubeglass.log.1, so it doesn't grow without bound.
func TestFileLog_RotatesBySize(t *testing.T) {
	dir := t.TempDir()
	logs := &fileLog{maxSize: 1000}
	path := logs.openFile(dir, "kubeglass.log")
	if path == "" {
		t.Fatal("log file not opened")
	}
	t.Cleanup(func() { _ = logs.file.Close() })
	logger := zerolog.New(logs)
	for range 50 {
		logger.Info().Str("path", "/api/v1/pods").Msg("HTTP request")
	}
	cur, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if cur.Size() > 1000 {
		t.Errorf("kubeglass.log is %d bytes, over the 1000 it may have", cur.Size())
	}
	old, err := os.Stat(filepath.Join(dir, "kubeglass.log.1"))
	if err != nil || old.Size() == 0 || old.Size() > 1000 {
		t.Errorf("kubeglass.log.1: %v, %v; want the previous part", old, err)
	}
}

// Where the open log can't be renamed (Windows, without FILE_SHARE_DELETE),
// rotating closes it first. A rename that still fails is tried once: the
// log says so, once, and keeps everything in the one file until the next
// start, rather than trying again on every line.
func TestFileLog_RenameFails(t *testing.T) {
	var tries int
	prev := renameLog
	renameLog = func(string, string) error { tries++; return os.ErrPermission }
	t.Cleanup(func() { renameLog = prev })

	dir := t.TempDir()
	logs := &fileLog{maxSize: 1000}
	path := logs.openFile(dir, "kubeglass.log")
	t.Cleanup(func() { _ = logs.file.Close() })
	logger := zerolog.New(logs)
	for range 50 {
		logger.Info().Str("path", "/api/v1/pods").Msg("HTTP request")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if tries != 1 {
		t.Errorf("rename tried %d times, want once", tries)
	}
	if n := strings.Count(string(data), "HTTP request"); n != 50 {
		t.Errorf("the log has %d of the 50 lines", n)
	}
	if n := strings.Count(string(data), "can't be rotated"); n != 1 {
		t.Errorf("the log says %d times that it can't be rotated, want once:\n%s", n, data)
	}
}

// The lines name the cluster that stopped answering. When the user
// switches to another cluster meanwhile, that one's answer doesn't read
// as the first one coming back; the first one's does, whatever came in
// between, so the last line about a cluster is never that it is down
// when it answers.
func TestAnswerWatch_NamesTheClusterThatFailed(t *testing.T) {
	var w answerWatch
	down := errors.New("connection refused")
	steps := []struct {
		context string
		err     error
		want    string
	}{
		{"a", down, "Cluster a stopped answering"},
		{"a", down, ""},
		{"b", nil, ""},
		{"a", nil, "Cluster a answers again"},
		{"b", down, "Cluster b stopped answering"},
		{"a", down, "Cluster a stopped answering"},
		{"b", down, ""},
		{"b", nil, "Cluster b answers again"},
		{"b", nil, ""},
	}
	for i, s := range steps {
		if got := w.observe(s.context, s.err); got != s.want {
			t.Errorf("step %d (%s, %v): %q, want %q", i, s.context, s.err, got, s.want)
		}
	}
}

// Rotation closes the file before it renames it: Windows doesn't rename
// a file that is open. (No CI job runs these tests on Windows.)
func TestFileLog_ClosesBeforeRenaming(t *testing.T) {
	logs := &fileLog{maxSize: 1000}
	var openAtRename []bool
	prev := renameLog
	renameLog = func(from, to string) error {
		_, err := logs.file.WriteString("x")
		openAtRename = append(openAtRename, !errors.Is(err, os.ErrClosed))
		return os.Rename(from, to)
	}
	t.Cleanup(func() { renameLog = prev })
	logs.openFile(t.TempDir(), "kubeglass.log")
	t.Cleanup(func() { _ = logs.file.Close() })
	logger := zerolog.New(logs)
	for range 50 {
		logger.Info().Str("path", "/api/v1/pods").Msg("HTTP request")
	}
	if len(openAtRename) == 0 {
		t.Fatal("never rotated")
	}
	for i, open := range openAtRename {
		if open {
			t.Errorf("rotation %d renamed the log while it was open", i)
		}
	}
}

// When the log can't be opened again after rotating, KubeGlass says so
// once, at the terminal's error output, since the log can't.
func TestFileLog_ReopenFails(t *testing.T) {
	var notice bytes.Buffer
	prevNotice, prevOpen := logNotice, openLog
	logNotice = &notice
	opens := 0
	openLog = func(name string, flag int, perm os.FileMode) (*os.File, error) {
		if opens++; opens > 1 {
			return nil, os.ErrPermission
		}
		return os.OpenFile(name, flag, perm) //nolint:gosec // the test's own temp file
	}
	t.Cleanup(func() { logNotice, openLog = prevNotice, prevOpen })
	logs := &fileLog{maxSize: 1000}
	logs.openFile(t.TempDir(), "kubeglass.log")
	logger := zerolog.New(logs)
	for range 50 {
		logger.Info().Str("path", "/api/v1/pods").Msg("HTTP request")
	}
	if n := strings.Count(notice.String(), "kubeglass.log"); n != 1 {
		t.Errorf("said %d times that the log is off, want once: %q", n, notice.String())
	}
}
