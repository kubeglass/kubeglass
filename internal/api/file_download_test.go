// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/tools/remotecommand"
	utilexec "k8s.io/client-go/util/exec"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

const downloadURL = "/api/v1/namespaces/shop/pods/web-1/files/download?container=app&path=/tmp/data.bin"

// downloadRouter is the API, with RecoveryMiddleware in front as the
// server has it, whose downloads run command.
func downloadRouter(t *testing.T, command func(ctx context.Context, stdin io.Reader, stdout, stderr io.Writer) error) http.Handler {
	t.Helper()
	h, r := testAPIRouter(t)
	h.newPodExecutor = func(_, _ string, _ *corev1.PodExecOptions) (remotecommand.Executor, error) {
		return &clientGoExecutor{command: command}, nil
	}
	return middleware.RecoveryMiddleware(r)
}

func exitCode(code int) error {
	return utilexec.CodeExitError{Err: errors.New("command terminated with non-zero exit code"), Code: code}
}

func TestDownload_StreamsTheFile(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(downloadRouter(t, func(_ context.Context, _ io.Reader, stdout, _ io.Writer) error {
		for range 3 {
			_, _ = io.WriteString(stdout, "chunk;")
		}
		return nil
	}))
	defer srv.Close()
	resp, err := srv.Client().Get(srv.URL + downloadURL)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil || string(body) != "chunk;chunk;chunk;" {
		t.Fatalf("body %q, %v", body, err)
	}
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Disposition") != "attachment; filename=data.bin" {
		t.Errorf("status %d, Content-Disposition %q", resp.StatusCode, resp.Header.Get("Content-Disposition"))
	}
}

// A command that fails before writing anything answers with its error,
// not with an empty attachment.
func TestDownload_FailsBeforeTheFirstByte(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name   string
		stderr string
		err    error
		code   int
	}{
		{"no such file", "cat: can't open '/tmp/data.bin': No such file or directory", exitCode(1), http.StatusNotFound},
		{"no read permission", "cat: can't open '/tmp/data.bin': Permission denied", exitCode(1), http.StatusForbidden},
		{"no exec permission", "", errors.New(`pods "web-1" is forbidden: User "viewer" cannot create resource "pods/exec"`), http.StatusForbidden},
		{"no shell or cat", "", errors.New(`exec: "cat": executable file not found in $PATH`), http.StatusUnprocessableEntity},
	} {
		rec := httptest.NewRecorder()
		downloadRouter(t, func(_ context.Context, _ io.Reader, _, stderr io.Writer) error {
			_, _ = io.WriteString(stderr, tc.stderr)
			return tc.err
		}).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, downloadURL, nil))
		if rec.Code != tc.code {
			t.Errorf("%s: status %d, want %d; %s", tc.name, rec.Code, tc.code, rec.Body.String())
		}
		if cd := rec.Header().Get("Content-Disposition"); cd != "" {
			t.Errorf("%s: an error came as an attachment (%s)", tc.name, cd)
		}
	}
}

func TestDownload_EmptyFile(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	downloadRouter(t, func(context.Context, io.Reader, io.Writer, io.Writer) error { return nil }).
		ServeHTTP(rec, httptest.NewRequest(http.MethodGet, downloadURL, nil))
	requireStatus(t, rec, http.StatusOK)
	if rec.Body.Len() != 0 || rec.Header().Get("Content-Disposition") == "" {
		t.Errorf("an empty file: %d bytes, Content-Disposition %q", rec.Body.Len(), rec.Header().Get("Content-Disposition"))
	}
}

// A download that fails midway is broken off: the browser must not keep
// the part it got as the whole file.
func TestDownload_FailsMidway(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(downloadRouter(t, func(_ context.Context, _ io.Reader, stdout, stderr io.Writer) error {
		_, _ = io.WriteString(stdout, strings.Repeat("part", 1024))
		_, _ = io.WriteString(stderr, "error: unable to upgrade connection: pod not found")
		return errors.New("pod web-1 was deleted")
	}))
	defer srv.Close()
	resp, err := srv.Client().Get(srv.URL + downloadURL)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if _, err := io.ReadAll(resp.Body); err == nil {
		t.Error("the broken download read as complete")
	}
}

// A client that stops reading doesn't hold the handler: when the
// transfer's context ends, the write waiting for the client gives up and
// the handler returns (go test -race checks nothing writes after that).
func TestDownload_EndsWhileTheClientIsntReading(t *testing.T) {
	t.Parallel()
	returned := make(chan time.Time, 1)
	inner := downloadRouter(t, func(ctx context.Context, _ io.Reader, stdout, _ io.Writer) error {
		chunk := make([]byte, 64<<10)
		for ctx.Err() == nil {
			if _, err := stdout.Write(chunk); err != nil {
				return err
			}
		}
		return ctx.Err()
	})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() { returned <- time.Now() }()
		ctx, cancel := context.WithTimeout(r.Context(), 300*time.Millisecond)
		defer cancel()
		inner.ServeHTTP(w, r.WithContext(ctx))
	}))
	defer srv.Close()
	start := time.Now()
	resp, err := srv.Client().Get(srv.URL + downloadURL)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	// Don't read; the handler must end on its own.
	select {
	case at := <-returned:
		if d := at.Sub(start); d > 5*time.Second {
			t.Errorf("the handler took %v to end", d)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the handler is still writing to a client that doesn't read")
	}
}

const archiveURL = downloadURL + "&archive=true"

// tarOf is a tar archive of files, in order, ended as Go's tar writer
// ends one: two zero blocks.
func tarOf(t *testing.T, files ...string) []byte {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, name := range files {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(name)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(tw, name); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// download gets target from a server whose downloads run command: the
// response and its body, or why they couldn't be read whole (a download
// broken off before its headers went has no response).
func download(t *testing.T, target string, command func(ctx context.Context, stdin io.Reader, stdout, stderr io.Writer) error) (*http.Response, []byte, error) {
	t.Helper()
	srv := httptest.NewServer(downloadRouter(t, command))
	t.Cleanup(srv.Close)
	resp, err := srv.Client().Get(srv.URL + target)
	if err != nil {
		return nil, nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	return resp, body, err
}

// writesInChunks writes data to stdout a few KiB at a time, as the exec
// stream hands it on, and stderr, and ends with exit.
func writesInChunks(data []byte, stderr string, exit error) func(context.Context, io.Reader, io.Writer, io.Writer) error {
	return func(_ context.Context, _ io.Reader, stdout, errOut io.Writer) error {
		for rest := data; len(rest) > 0; {
			n := min(len(rest), 3000)
			if _, err := stdout.Write(rest[:n]); err != nil {
				return err
			}
			rest = rest[n:]
		}
		_, _ = io.WriteString(errOut, stderr)
		return exit
	}
}

// tar that couldn't read some files says so and exits 1 (BusyBox) or 2
// (GNU tar), but it wrote the others and ended the archive: the download
// is complete.
func TestDownload_ArchiveWithoutTheFilesTarCouldNotRead(t *testing.T) {
	t.Parallel()
	archive := tarOf(t, "tmp/data.bin/a", "tmp/data.bin/b")
	// GNU tar pads the archive to its 10 KiB record.
	padded := append(bytes.Clone(archive), make([]byte, 10240-len(archive)%10240)...)
	for _, tc := range []struct {
		name, stderr string
		archive      []byte
		exit         int
	}{
		{"BusyBox", "tar: can't open 'tmp/data.bin/secret': Permission denied\ntar: error exit delayed from previous errors\n", archive, 1},
		{"GNU tar", "tar: tmp/data.bin/secret: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n", padded, 2},
		{"GNU tar, a file changed", "tar: tmp/data.bin/a: file changed as we read it\n", padded, 1},
	} {
		resp, body, err := download(t, archiveURL, writesInChunks(tc.archive, tc.stderr, exitCode(tc.exit)))
		if err != nil || !bytes.Equal(body, tc.archive) {
			t.Errorf("%s: read %d of %d bytes, %v", tc.name, len(body), len(tc.archive), err)
			continue
		}
		if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Disposition") != "attachment; filename=data.bin.tar" {
			t.Errorf("%s: status %d, Content-Disposition %q", tc.name, resp.StatusCode, resp.Header.Get("Content-Disposition"))
		}
	}
}

// tar of a path it can't read writes only the zeros that end an archive:
// the download answers with the path's error, not an empty archive.
func TestDownload_ArchiveOfAPathTarCouldNotRead(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, stderr string
		zeros, exit  int
		status       int
	}{
		{"gone, BusyBox", "tar: tmp/data.bin: No such file or directory\ntar: error exit delayed from previous errors\n", 1024, 1, http.StatusNotFound},
		{"gone, GNU tar", "tar: tmp/data.bin: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\n", 10240, 2, http.StatusNotFound},
		{"unreadable, GNU tar", "tar: tmp/data.bin: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n", 10240, 2, http.StatusForbidden},
	} {
		resp, body, err := download(t, archiveURL, writesInChunks(make([]byte, tc.zeros), tc.stderr, exitCode(tc.exit)))
		if err != nil {
			t.Errorf("%s: %v, want %d with the error", tc.name, err, tc.status)
			continue
		}
		if resp.StatusCode != tc.status || resp.Header.Get("Content-Disposition") != "" || bytes.Count(body, []byte{0}) > 0 {
			t.Errorf("%s: status %d, Content-Disposition %q, %d zero bytes; want %d with the error", tc.name, resp.StatusCode, resp.Header.Get("Content-Disposition"), bytes.Count(body, []byte{0}), tc.status)
		}
	}

	// Zeros a command that ended well wrote are what it wrote.
	resp, body, err := download(t, archiveURL, writesInChunks(make([]byte, 1024), "", nil))
	if err != nil || resp.StatusCode != http.StatusOK || len(body) != 1024 {
		t.Errorf("zeros and exit 0: %d bytes, %v", len(body), err)
	}
}

// An archive that stops before its end, or a command that fails otherwise
// after writing, is broken off; so is a file that cat couldn't read whole.
func TestDownload_ArchiveThatStopsMidway(t *testing.T) {
	t.Parallel()
	archive := tarOf(t, "tmp/data.bin/a", "tmp/data.bin/b")
	for _, tc := range []struct {
		name, target string
		data         []byte
		exit         error
	}{
		{"tar cut off", archiveURL, archive[:len(archive)-1024], exitCode(2)},
		{"tar killed", archiveURL, archive, exitCode(137)},
		{"the stream broke", archiveURL, archive, errors.New("error reading from error stream: connection reset by peer")},
		{"cat", downloadURL, []byte(strings.Repeat("part", 1024)), exitCode(1)},
	} {
		if _, _, err := download(t, tc.target, writesInChunks(tc.data, "", tc.exit)); err == nil {
			t.Errorf("%s: the broken download read as complete", tc.name)
		}
	}
}
