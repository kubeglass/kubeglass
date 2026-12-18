// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Downloading a file from a running container (handleFileDownload): `cat`
// for a file or `tar cf -` for a directory, through the Kubernetes exec API
// over SPDY, streamed to the response as application/octet-stream. A path
// containing ".." is rejected, so it can't climb out of the directory it
// names.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path"
	"slices"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/tools/remotecommand"
	"k8s.io/client-go/util/exec"
)

const (
	// FileDownloadPattern is the download route. The server exempts it from
	// the API's request timeout, which would hold the whole file in memory
	// and cut it off after 30 seconds; FileTransferTimeout applies instead.
	FileDownloadPattern = "GET /api/v1/namespaces/{namespace}/pods/{pod}/files/download"
	// FileTransferTimeout bounds an upload or a download, from the request
	// to its last byte.
	FileTransferTimeout = 15 * time.Minute
)

// validateFilePath checks that a file path is safe for use with in-container
// tar operations. It rejects empty paths, paths with a ".." segment, and
// paths that resolve outside the root directory after cleaning. A name
// that only contains two dots, such as the "..data" of a mounted
// ConfigMap or "notes..txt", is a name like any other.
// Returns the cleaned, absolute path ready to use with tar.
//
// A container path is a Linux path whatever KubeGlass runs on, so it is
// cleaned with package path: on Windows, path/filepath would make "/tmp"
// `\tmp` and read a backslash in a name as a separator.
func validateFilePath(p string) (string, error) {
	if p == "" {
		return "", fmt.Errorf("path must not be empty")
	}
	if slices.Contains(strings.Split(p, "/"), "..") {
		return "", fmt.Errorf("path must not contain '..'")
	}
	cleaned := path.Clean(p)
	if !path.IsAbs(cleaned) {
		cleaned = "/" + cleaned
	}
	// Defense-in-depth: ensure the cleaned path is still rooted at "/"
	// (path.Clean should guarantee this, but verify explicitly).
	if !strings.HasPrefix(cleaned, "/") {
		return "", fmt.Errorf("path must resolve to an absolute path")
	}
	return cleaned, nil
}

// downloadWriteTimeout is the longest one write of a download waits for
// the browser to take it, so a client that stopped reading doesn't hold
// the exec stream until FileTransferTimeout.
const downloadWriteTimeout = time.Minute

// handleFileDownload streams a file from a pod container to the HTTP client.
//
// GET /api/v1/namespaces/{namespace}/pods/{pod}/files/download?container=<c>&path=<p>[&archive=true]
//
// A file is streamed as-is (`cat`). With archive=true, which directories
// need, the path is sent as a tar archive (`tar cf -`). The attachment
// headers go with the file's first bytes: a command that fails before
// writing any (no such file, no permission, no exec rights) answers with
// its error, and one that fails midway breaks the response off, so the
// browser doesn't keep a truncated file as complete.
//
// tar that couldn't read some files (exit 1 or 2) still writes the rest
// and ends the archive: that download is complete, and the files it left
// out are logged. An archive of a path that is gone holds only the zeros
// that end an archive, so those are held back until something else comes,
// and that path answers with its error too.
func (h *Handler) handleFileDownload(w http.ResponseWriter, r *http.Request) {
	target, ok := h.podFileTarget(w, r)
	if !ok {
		return
	}
	release, ok := h.takeTransferSlot(w, r)
	if !ok {
		return
	}
	defer release()

	userID, _ := getUserFromContext(r)
	logger := h.logger.With().Str("user", userID).Str("namespace", target.namespace).Str("pod", target.pod).
		Str("container", target.container).Str("path", target.path).Logger()
	logger.Info().Msg("Downloading file from pod container")

	// tar runs in / with the path relative to it; validateFilePath made it
	// clean and absolute.
	archive := r.URL.Query().Get("archive") == "true"
	cmd := []string{"cat", "--", target.path}
	if archive {
		cmd = []string{"tar", "cf", "-", "-C", "/", strings.TrimPrefix(target.path, "/")}
	}
	executor, err := h.podExecutor(r, target.namespace, target.pod, &corev1.PodExecOptions{
		Container: target.container, Command: cmd, Stdout: true, Stderr: true,
	})
	if err != nil {
		logger.Error().Err(err).Msg("Failed to create SPDY executor for file download")
		writeError(w, r, http.StatusInternalServerError, ErrCodeInternalError, "failed to initialize exec transport")
		return
	}

	fileName := path.Base(target.path)
	if archive {
		fileName += ".tar"
	}
	ctx, cancel := context.WithTimeout(r.Context(), FileTransferTimeout)
	defer cancel()
	rc := http.NewResponseController(w)
	out := &downloadWriter{w: w, rc: rc, cancel: cancel, archive: archive, header: func() {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": fileName}))
	}}
	// Capped, so a container can't fill the server's memory through stderr.
	stderr := &limitedBuffer{max: 64 << 10}
	errW := &syncWriter{w: stderr}
	err = executor.StreamWithContext(ctx, remotecommand.StreamOptions{Stdout: out, Stderr: errW})
	if err != nil {
		// A write still waiting for the browser gives up, so close returns.
		_ = rc.SetWriteDeadline(time.Now())
	} else {
		out.flush()
	}
	wrote, ended := out.close()
	errW.close()
	_ = rc.SetWriteDeadline(time.Time{})

	switch {
	case err == nil && !wrote:
		out.header() // an empty file
		w.WriteHeader(http.StatusOK)
	case err == nil:
		logger.Info().Msg("File download completed")
	case !wrote:
		writePodExecError(w, r, err, stderr.String(), target.path)
	case archive && ended && skippedFiles(err) && ctx.Err() == nil:
		logger.Info().Str("stderr", stderr.String()).Msg("Directory download completed without the files tar couldn't read")
	default:
		// The status line went with the first bytes: breaking the
		// connection off is the one way left to say the file isn't whole.
		logger.Error().Err(err).Str("stderr", stderr.String()).Msg("File download broke off")
		panic(http.ErrAbortHandler)
	}
}

// downloadWriter writes a download's bytes to the response. It sets the
// attachment headers with the first write, gives each write
// downloadWriteTimeout and ends the stream (cancel) when one fails. The
// exec API writes on a goroutine of its own that StreamWithContext doesn't
// wait for when its context ends; close stops writes to the response
// before the handler returns.
//
// For an archive it holds back the zero bytes it starts with: no tar
// archive starts with a zero block, so those are an archive of nothing.
type downloadWriter struct {
	mu      sync.Mutex
	w       io.Writer
	rc      *http.ResponseController
	cancel  context.CancelFunc
	header  func()
	archive bool
	held    int // zero bytes held back
	wrote   bool
	closed  bool
	// n counts the bytes written and zeros the zero bytes they end with.
	n, zeros int64
}

// maxHeldZeros bounds the zeros held back; tar ends an archive with at
// most one record of them (10 KiB by default).
const maxHeldZeros = 1 << 20

func (d *downloadWriter) Write(p []byte) (int, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return 0, errOutputClosed
	}
	if len(p) == 0 {
		return 0, nil // the headers go with the first byte
	}
	if d.archive && !d.wrote && d.held+len(p) <= maxHeldZeros && !slices.ContainsFunc(p, func(b byte) bool { return b != 0 }) {
		d.held += len(p)
		return len(p), nil
	}
	if err := d.writeHeld(); err != nil {
		return 0, err
	}
	return d.write(p)
}

// flush writes the zeros held back: the command ended well, so they are
// what it wrote.
func (d *downloadWriter) flush() {
	d.mu.Lock()
	defer d.mu.Unlock()
	if !d.closed {
		_ = d.writeHeld()
	}
}

func (d *downloadWriter) writeHeld() error {
	if d.held == 0 {
		return nil
	}
	held := make([]byte, d.held)
	d.held = 0
	_, err := d.write(held)
	return err
}

func (d *downloadWriter) write(p []byte) (int, error) {
	if !d.wrote {
		d.header()
		d.wrote = true
	}
	_ = d.rc.SetWriteDeadline(time.Now().Add(downloadWriteTimeout))
	n, err := d.w.Write(p)
	d.n += int64(n)
	last := n - 1 // the last byte that isn't zero
	for last >= 0 && p[last] == 0 {
		last--
	}
	if last < 0 {
		d.zeros += int64(n)
	} else {
		d.zeros = int64(n - 1 - last)
	}
	if err != nil {
		d.cancel()
	}
	return n, err
}

// close waits for a write in progress, refuses the ones after it and says
// whether anything was written, and whether it ended as a tar archive
// does: in whole blocks, the last two of them zeros.
func (d *downloadWriter) close() (wrote, ended bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.closed = true
	return d.wrote, d.n%512 == 0 && d.zeros >= 1024
}

// skippedFiles reports tar's exit after it couldn't read some files: 1
// (BusyBox, or GNU tar for a file that changed as it read it) or 2 (GNU
// tar for one it couldn't open). It writes the others and ends the archive.
func skippedFiles(err error) bool {
	var code exec.CodeExitError
	return errors.As(err, &code) && (code.Code == 1 || code.Code == 2)
}

// limitedBuffer - a bytes.Buffer that silently stops accepting writes once a
// maximum size is reached. Used to cap stderr output from in-container exec
// streams, preventing a malicious container from exhausting server memory.

type limitedBuffer struct {
	buf bytes.Buffer
	max int
}

func (lb *limitedBuffer) Write(p []byte) (n int, err error) {
	remaining := lb.max - lb.buf.Len()
	if remaining <= 0 {
		return len(p), nil // discard silently
	}
	if len(p) > remaining {
		p = p[:remaining]
	}
	return lb.buf.Write(p)
}

func (lb *limitedBuffer) String() string {
	return lb.buf.String()
}
