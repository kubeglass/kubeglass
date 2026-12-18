// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rs/zerolog"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/tools/remotecommand"
	utilexec "k8s.io/client-go/util/exec"

	"github.com/kubeglass/kubeglass/internal/audit"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// execResult is what a fake command does: its output, and how it ends.
type execResult struct {
	stdout, stderr string
	code           int   // a non-zero exit code
	err            error // an exec failure, such as a missing sh
}

// fakeContainer answers the upload's check and write commands.
type fakeContainer struct {
	check, write execResult

	mu    sync.Mutex
	cmds  [][]string
	stdin []byte // what the write command read
}

func (c *fakeContainer) executor(_, _ string, opts *corev1.PodExecOptions) (remotecommand.Executor, error) {
	c.mu.Lock()
	c.cmds = append(c.cmds, opts.Command)
	c.mu.Unlock()
	return &fakeExecutor{c: c, cmd: opts.Command}, nil
}

func (c *fakeContainer) commands() [][]string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.cmds
}

type fakeExecutor struct {
	c   *fakeContainer
	cmd []string
}

func (e *fakeExecutor) Stream(o remotecommand.StreamOptions) error {
	return e.StreamWithContext(context.Background(), o)
}

func (e *fakeExecutor) StreamWithContext(_ context.Context, o remotecommand.StreamOptions) error {
	res := e.c.check
	if len(e.cmd) > 2 && e.cmd[2] == uploadWriteScript {
		res = e.c.write
		// A command that fails stops before reading its stdin.
		if o.Stdin != nil && res.code == 0 && res.err == nil {
			data, _ := io.ReadAll(o.Stdin)
			e.c.mu.Lock()
			e.c.stdin = data
			e.c.mu.Unlock()
		}
	}
	_, _ = io.WriteString(o.Stdout, res.stdout)
	_, _ = io.WriteString(o.Stderr, res.stderr)
	if res.err != nil {
		return res.err
	}
	if res.code != 0 {
		return utilexec.CodeExitError{Err: fmt.Errorf("command terminated with exit code %d", res.code), Code: res.code}
	}
	return nil
}

// uploadRouter is the API with exec going to c.
func uploadRouter(t *testing.T, c *fakeContainer) *http.ServeMux {
	t.Helper()
	h, r := testAPIRouter(t)
	h.newPodExecutor = c.executor
	return r
}

func uploadPath(dir, name string, extra ...string) string {
	q := url.Values{"container": {"app"}, "path": {dir}, "name": {name}}
	for i := 0; i+1 < len(extra); i += 2 {
		q.Set(extra[i], extra[i+1])
	}
	return "/api/v1/namespaces/shop/pods/web-1/files/upload?" + q.Encode()
}

func upload(t *testing.T, h http.Handler, target, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, target, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/octet-stream")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func errorMessage(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct {
		Message string `json:"message"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode error: %v; body = %s", err, rec.Body.String())
	}
	return body.Message
}

func TestUpload_SendsTarWhenTheImageHasTar(t *testing.T) {
	t.Parallel()
	c := &fakeContainer{check: execResult{stdout: "tar\n"}}
	rec := upload(t, uploadRouter(t, c), uploadPath("/tmp", "report.csv"), "a,b\n1,2\n")
	requireStatus(t, rec, http.StatusCreated)

	var got PodFileUpload
	decodeAPIResponse(t, rec, &got)
	if got.Path != "/tmp/report.csv" || got.Size != 8 {
		t.Errorf("answer = %+v, want /tmp/report.csv, 8 bytes", got)
	}

	cmds := c.commands()
	if len(cmds) != 2 {
		t.Fatalf("ran %d commands, want the check and the write", len(cmds))
	}
	check, write := cmds[0], cmds[1]
	tmp := check[7]
	if !strings.HasPrefix(tmp, ".kubeglass-upload-") {
		t.Errorf("temporary name %q isn't hidden", tmp)
	}
	wantCheck := []string{"sh", "-c", uploadCheckScript, "sh", "/tmp", "report.csv", "0", tmp}
	if fmt.Sprint(check) != fmt.Sprint(wantCheck) {
		t.Errorf("check = %q, want %q", check, wantCheck)
	}
	wantWrite := []string{"sh", "-c", uploadWriteScript, "sh", "/tmp", "report.csv", tmp, "tar", "0", "8"}
	if fmt.Sprint(write) != fmt.Sprint(wantWrite) {
		t.Errorf("write = %q, want %q", write, wantWrite)
	}

	// The archive holds the file under its temporary name only.
	tr := tar.NewReader(bytes.NewReader(c.stdin))
	hdr, err := tr.Next()
	if err != nil {
		t.Fatalf("stdin isn't a tar archive: %v", err)
	}
	content, _ := io.ReadAll(tr)
	if hdr.Name != tmp || hdr.Typeflag != tar.TypeReg || hdr.Size != 8 || string(content) != "a,b\n1,2\n" {
		t.Errorf("archive entry %q (%d bytes) = %q", hdr.Name, hdr.Size, content)
	}
	if _, err := tr.Next(); !errors.Is(err, io.EOF) {
		t.Errorf("the archive has more than one entry: %v", err)
	}
}

func TestUpload_SendsTheBytesToCatWithoutTar(t *testing.T) {
	t.Parallel()
	c := &fakeContainer{check: execResult{stdout: "cat\n"}}
	rec := upload(t, uploadRouter(t, c), uploadPath("/data", "blob.bin", "overwrite", "true"), "\x00\x01binary")
	requireStatus(t, rec, http.StatusCreated)

	cmds := c.commands()
	if len(cmds) != 2 {
		t.Fatalf("ran %d commands, want 2", len(cmds))
	}
	if cmds[0][6] != "1" {
		t.Errorf("check overwrite flag = %q, want 1", cmds[0][6])
	}
	wantWrite := []string{"sh", "-c", uploadWriteScript, "sh", "/data", "blob.bin", cmds[0][7], "cat", "1", "8"}
	if fmt.Sprint(cmds[1]) != fmt.Sprint(wantWrite) {
		t.Errorf("write = %q, want %q", cmds[1], wantWrite)
	}
	if string(c.stdin) != "\x00\x01binary" {
		t.Errorf("cat read %q", c.stdin)
	}
}

func TestUpload_RefusesNamesAndPathsThatLeaveTheDirectory(t *testing.T) {
	t.Parallel()
	c := &fakeContainer{check: execResult{stdout: "cat\n"}}
	r := uploadRouter(t, c)
	for _, tc := range []struct{ dir, name string }{
		{"/tmp", "../etc/passwd"},
		{"/tmp", ".."},
		{"/tmp", "."},
		{"/tmp", "a/b"},
		{"/tmp", "/etc/passwd"},
		{"/tmp", "nul\x00byte"},
		{"/tmp", "line\nbreak"},
		{"/tmp", "tab\tname"},
		{"/tmp", "invoice\u202egpj.exe"}, // shows as invoiceexe.jpg
		{"/tmp", "bad\xffutf8"},
		{"/tmp", ""},
		{"/tmp", strings.Repeat("x", 256)},
		{"/tmp/../etc", "passwd"},
		{"", "file"},
	} {
		rec := upload(t, r, uploadPath(tc.dir, tc.name), "x")
		if rec.Code != http.StatusBadRequest {
			t.Errorf("dir %q name %q: status %d, want 400", tc.dir, tc.name, rec.Code)
		}
	}
	if n := len(c.commands()); n != 0 {
		t.Errorf("ran %d commands for refused uploads", n)
	}
}

func TestUpload_TakesNamesWithDotsAndUnicode(t *testing.T) {
	t.Parallel()
	for _, name := range []string{"notes..txt", "...", ".hidden", "-rf", "räksmörgås ✓.txt", "日本語.md"} {
		c := &fakeContainer{check: execResult{stdout: "cat\n"}}
		rec := upload(t, uploadRouter(t, c), uploadPath("/tmp", name), "x")
		if rec.Code != http.StatusCreated {
			t.Errorf("name %q: status %d, want 201; %s", name, rec.Code, rec.Body.String())
		}
	}
}

// A check runs only the check, so a client learns of a refusal before it
// sends the file.
func TestUpload_CheckSendsNoFile(t *testing.T) {
	t.Parallel()
	c := &fakeContainer{check: execResult{stdout: "tar\n"}}
	r := uploadRouter(t, c)
	rec := upload(t, r, uploadPath("/tmp", "a.txt", "check", "true"), "")
	requireStatus(t, rec, http.StatusNoContent)
	if cmds := c.commands(); len(cmds) != 1 || cmds[0][2] != uploadCheckScript {
		t.Errorf("a check ran %q, want only the check script", cmds)
	}

	// The refusals an upload would get.
	c = &fakeContainer{check: execResult{code: uploadExitExists}}
	requireStatus(t, upload(t, uploadRouter(t, c), uploadPath("/tmp", "a.txt", "check", "true"), ""), http.StatusConflict)
	c = &fakeContainer{check: execResult{err: errors.New(`exec: "sh": executable file not found in $PATH`)}}
	requireStatus(t, upload(t, uploadRouter(t, c), uploadPath("/tmp", "a.txt", "check", "true"), ""), http.StatusUnprocessableEntity)

	// A check with a body is a mistake.
	c = &fakeContainer{check: execResult{stdout: "tar\n"}}
	requireStatus(t, upload(t, uploadRouter(t, c), uploadPath("/tmp", "a.txt", "check", "true"), "data"), http.StatusBadRequest)
	if n := len(c.commands()); n != 0 {
		t.Errorf("ran %d commands for a check with a body", n)
	}
}

func TestUpload_TooLarge(t *testing.T) {
	t.Parallel()
	c := &fakeContainer{check: execResult{stdout: "cat\n"}}
	req := httptest.NewRequest(http.MethodPost, uploadPath("/tmp", "big.iso"), strings.NewReader("x"))
	req.ContentLength = MaxUploadBytes + 1
	rec := httptest.NewRecorder()
	uploadRouter(t, c).ServeHTTP(rec, req)
	requireStatus(t, rec, http.StatusRequestEntityTooLarge)
	if msg := errorMessage(t, rec); !strings.Contains(msg, "256 MiB") {
		t.Errorf("message %q doesn't say the limit", msg)
	}
	if n := len(c.commands()); n != 0 {
		t.Errorf("ran %d commands for a refused upload", n)
	}
}

func TestUpload_NeedsAContentLength(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest(http.MethodPost, uploadPath("/tmp", "a.txt"), strings.NewReader("x"))
	req.ContentLength = -1
	rec := httptest.NewRecorder()
	uploadRouter(t, &fakeContainer{}).ServeHTTP(rec, req)
	requireStatus(t, rec, http.StatusLengthRequired)
}

func TestUpload_ReadOnlyRefusesIt(t *testing.T) {
	t.Parallel()
	c := &fakeContainer{check: execResult{stdout: "cat\n"}}
	r := uploadRouter(t, c)

	rec := upload(t, middleware.ReadOnly(true)(r), uploadPath("/tmp", "a.txt"), "x")
	requireStatus(t, rec, http.StatusForbidden)

	// A cluster the user marked read-only.
	req := httptest.NewRequest(http.MethodPost, uploadPath("/tmp", "a.txt"), strings.NewReader("x"))
	req.Header.Set(middleware.HeaderReadOnly, "1")
	rec = httptest.NewRecorder()
	middleware.ReadOnly(false)(r).ServeHTTP(rec, req)
	requireStatus(t, rec, http.StatusForbidden)

	if n := len(c.commands()); n != 0 {
		t.Errorf("ran %d commands in read-only mode", n)
	}
}

func TestUpload_ExistingFileIsAConflictWithoutOverwrite(t *testing.T) {
	t.Parallel()
	c := &fakeContainer{check: execResult{code: uploadExitExists}}
	rec := upload(t, uploadRouter(t, c), uploadPath("/tmp", "a.txt"), "new")
	requireStatus(t, rec, http.StatusConflict)
	if msg := errorMessage(t, rec); msg != "a.txt already exists in /tmp." {
		t.Errorf("message = %q", msg)
	}
	if n := len(c.commands()); n != 1 {
		t.Errorf("ran %d commands, want only the check", n)
	}

	// The file appeared while the upload arrived.
	c = &fakeContainer{check: execResult{stdout: "tar\n"}, write: execResult{code: uploadExitExists}}
	requireStatus(t, upload(t, uploadRouter(t, c), uploadPath("/tmp", "a.txt"), "new"), http.StatusConflict)
}

func TestUpload_SaysWhyTheContainerCantTakeIt(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		check execResult
		write execResult
		code  int
		says  string
	}{
		{"no shell", execResult{err: errors.New(`exec: "sh": executable file not found in $PATH: unknown`)}, execResult{}, http.StatusUnprocessableEntity, "has no shell"},
		{"no exec permission", execResult{err: errors.New(`pods "web-1" is forbidden: User "dev" cannot create resource "pods/exec" in API group "" in the namespace "shop"`)}, execResult{}, http.StatusForbidden, "pods/exec"},
		{"no directory", execResult{code: uploadExitNoDir, stderr: "sh: cd: can't cd to /nope: No such file or directory"}, execResult{}, http.StatusNotFound, "/tmp does not exist"},
		{"a directory there", execResult{code: uploadExitIsDir}, execResult{}, http.StatusConflict, "directory named a.txt"},
		{"no tools", execResult{code: uploadExitNoTools}, execResult{}, http.StatusUnprocessableEntity, "lacks the tools"},
		{"read-only filesystem", execResult{code: uploadExitNoCreate, stderr: "sh: can't create .kubeglass-upload-1: Read-only file system"}, execResult{}, http.StatusForbidden, "read-only filesystem"},
		{"no write permission", execResult{code: uploadExitNoCreate, stderr: "sh: 1: cannot create .kubeglass-upload-1: Permission denied"}, execResult{}, http.StatusForbidden, "may not write"},
		{"disk full", execResult{stdout: "cat\n"}, execResult{code: uploadExitWrite, stderr: "cat: write error: No space left on device"}, http.StatusInsufficientStorage, "no room"},
		{"no new files (BusyBox)", execResult{code: uploadExitNoCreate, stderr: "sh: can't create .kubeglass-upload-1: nonexistent directory"}, execResult{}, http.StatusNotFound, "/tmp doesn't take new files"},
		{"no new files (dash)", execResult{code: uploadExitNoCreate, stderr: "sh: 1: cannot create .kubeglass-upload-1: Directory nonexistent"}, execResult{}, http.StatusNotFound, "the directory doesn't exist"},
		{"no new files (bash)", execResult{code: uploadExitNoCreate, stderr: "sh: line 5: .kubeglass-upload-1: No such file or directory"}, execResult{}, http.StatusNotFound, "doesn't take new files"},
	} {
		c := &fakeContainer{check: tc.check, write: tc.write}
		rec := upload(t, uploadRouter(t, c), uploadPath("/tmp", "a.txt"), "content")
		if rec.Code != tc.code {
			t.Errorf("%s: status %d, want %d; body %s", tc.name, rec.Code, tc.code, rec.Body.String())
			continue
		}
		if msg := errorMessage(t, rec); !strings.Contains(msg, tc.says) {
			t.Errorf("%s: message %q doesn't say %q", tc.name, msg, tc.says)
		}
	}
}

// A body shorter than its Content-Length is an upload that broke off.
func TestUpload_ShortBody(t *testing.T) {
	t.Parallel()
	c := &fakeContainer{check: execResult{stdout: "cat\n"}}
	req := httptest.NewRequest(http.MethodPost, uploadPath("/tmp", "a.txt"), strings.NewReader("12345"))
	req.ContentLength = 10
	rec := httptest.NewRecorder()
	uploadRouter(t, c).ServeHTTP(rec, req)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestUpload_IsAudited(t *testing.T) {
	t.Parallel()
	ring := audit.NewRing(10)
	auditor := audit.NewAuditor(zerolog.Nop()).WithRing(ring)
	c := &fakeContainer{check: execResult{stdout: "tar\n"}}
	rec := upload(t, audit.Middleware(auditor)(uploadRouter(t, c)), uploadPath("/tmp", "a.txt"), "hello")
	requireStatus(t, rec, http.StatusCreated)

	events := ring.Recent(0)
	if len(events) != 1 {
		t.Fatalf("got %d audit events, want 1", len(events))
	}
	e := events[0]
	if e.Action != "upload" || e.Resource != "pods" || e.Namespace != "shop" || e.Name != "web-1" {
		t.Errorf("event = %s %s %s/%s", e.Action, e.Resource, e.Namespace, e.Name)
	}
	// The file's hash, taken as it streamed; the body isn't read ahead.
	sum := sha256.Sum256([]byte("hello"))
	for k, want := range map[string]string{"container": "app", "file": "/tmp/a.txt", "size_bytes": "5", "sha256": hex.EncodeToString(sum[:])} {
		if e.Details[k] != want {
			t.Errorf("details[%s] = %q, want %q", k, e.Details[k], want)
		}
	}
	if _, ok := e.Details["request_body_sha256"]; ok {
		t.Error("the audit middleware read the upload's body ahead of the handler")
	}
}

// shRunner runs an upload script in the sh on PATH, as the container's
// would run it, and returns its output and exit code. The scripts are also
// run under BusyBox by building this test for Linux and running it in a
// busybox pod, whose sh and tar are BusyBox's.
func shRunner(t *testing.T) func(script string, stdin []byte, args ...string) (string, int) {
	t.Helper()
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	return func(script string, stdin []byte, args ...string) (string, int) {
		cmd := exec.Command("sh", append([]string{"-c", script, "sh"}, args...)...)
		cmd.Stdin = bytes.NewReader(stdin)
		out, err := cmd.CombinedOutput()
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return string(out), exit.ExitCode()
		}
		if err != nil {
			t.Fatalf("sh: %v", err)
		}
		return string(out), 0
	}
}

// noTempLeft fails when an upload left its temporary file in dir.
func noTempLeft(t *testing.T, dir string) {
	t.Helper()
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".kubeglass-upload-") {
			t.Errorf("left %s behind", e.Name())
		}
	}
}

// The scripts run as the container's sh would run them, in a directory
// here: the file arrives whole under its name, or not at all.
func TestUploadScripts_InASh(t *testing.T) {
	t.Parallel()
	run := shRunner(t)
	dir := t.TempDir()
	content := []byte("first line\nsecond line\n")
	size := strconv.Itoa(len(content))
	const tmp = ".kubeglass-upload-test"

	out, code := run(uploadCheckScript, nil, dir, "notes.txt", "0", tmp)
	if code != 0 || (strings.TrimSpace(out) != "tar" && strings.TrimSpace(out) != "cat") {
		t.Fatalf("check: exit %d, output %q", code, out)
	}
	if _, err := os.Stat(filepath.Join(dir, tmp)); !os.IsNotExist(err) {
		t.Error("the check left its test file behind")
	}

	// As cat writes it.
	if out, code := run(uploadWriteScript, content, dir, "notes.txt", tmp, "cat", "0", size); code != 0 {
		t.Fatalf("write with cat: exit %d, %s", code, out)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "notes.txt")); !bytes.Equal(got, content) {
		t.Errorf("notes.txt = %q", got)
	}

	// Without overwrite, the file is there now.
	if _, code := run(uploadCheckScript, nil, dir, "notes.txt", "0", tmp); code != uploadExitExists {
		t.Errorf("check of an existing file: exit %d, want %d", code, uploadExitExists)
	}
	if _, code := run(uploadWriteScript, []byte("other"), dir, "notes.txt", tmp, "cat", "0", "5"); code != uploadExitExists {
		t.Errorf("write over an existing file: exit %d, want %d", code, uploadExitExists)
	}
	// A directory's name.
	if err := os.Mkdir(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, code := run(uploadCheckScript, nil, dir, "sub", "1", tmp); code != uploadExitIsDir {
		t.Errorf("check of a directory's name: exit %d, want %d", code, uploadExitIsDir)
	}
	// Fewer bytes than said: nothing replaces the file.
	if _, code := run(uploadWriteScript, []byte("short"), dir, "notes.txt", tmp, "cat", "1", "50"); code != uploadExitShort {
		t.Errorf("short write: exit %d, want %d", code, uploadExitShort)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "notes.txt")); !bytes.Equal(got, content) {
		t.Errorf("a short upload changed notes.txt to %q", got)
	}
	// A directory that isn't there.
	if _, code := run(uploadCheckScript, nil, filepath.Join(dir, "nope"), "a", "0", tmp); code != uploadExitNoDir {
		t.Errorf("check in a missing directory: exit %d, want %d", code, uploadExitNoDir)
	}
	// One the user may not write to says so, with the shell's reason.
	if os.Geteuid() != 0 {
		locked := filepath.Join(dir, "locked")
		if err := os.Mkdir(locked, 0o555); err != nil {
			t.Fatal(err)
		}
		out, code := run(uploadCheckScript, nil, locked, "a", "0", tmp)
		if code != uploadExitNoCreate || !strings.Contains(out, "Permission denied") {
			t.Errorf("check in a read-only directory: exit %d (%q), want %d and the reason", code, out, uploadExitNoCreate)
		}
		_ = os.Chmod(locked, 0o755)
	}

	// As tar unpacks it, overwriting; a name the shell would expand stays a name.
	if _, err := exec.LookPath("tar"); err == nil {
		var archive bytes.Buffer
		if err := writeTarFile(&archive, tmp, int64(len(content)), bytes.NewReader(content)); err != nil {
			t.Fatal(err)
		}
		name := "$(touch pwned) *.txt"
		if out, code := run(uploadWriteScript, archive.Bytes(), dir, name, tmp, "tar", "1", size); code != 0 {
			t.Fatalf("write with tar: exit %d, %s", code, out)
		}
		if got, _ := os.ReadFile(filepath.Join(dir, name)); !bytes.Equal(got, content) {
			t.Errorf("%s = %q", name, got)
		}
		if _, err := os.Stat(filepath.Join(dir, "pwned")); !os.IsNotExist(err) {
			t.Error("the shell ran a command from the file name")
		}
	}
	noTempLeft(t, dir)
}

// Names a shell could misread, a directory reached through a symlink, and
// symlinks where the file or its temporary name go.
func TestUploadScripts_NamesAndSymlinks(t *testing.T) {
	t.Parallel()
	run := shRunner(t)
	const tmp = ".kubeglass-upload-test"
	write := func(dir, name string, content []byte, overwrite bool) (string, int) {
		return run(uploadWriteScript, content, dir, name, tmp, "cat", shellFlag(overwrite), strconv.Itoa(len(content)))
	}
	dir := t.TempDir()

	for _, name := range []string{"-rf", "--help", "a b *.txt", "?", "notes..txt", "$HOME"} {
		if _, code := run(uploadCheckScript, nil, dir, name, "0", tmp); code != 0 {
			t.Errorf("check of %q: exit %d", name, code)
		}
		if out, code := write(dir, name, []byte(name), false); code != 0 {
			t.Errorf("write of %q: exit %d, %s", name, code, out)
		}
		if got, _ := os.ReadFile(filepath.Join(dir, name)); string(got) != name {
			t.Errorf("%q holds %q", name, got)
		}
	}

	// A directory reached through a symlink: the file lands in its target.
	real := filepath.Join(dir, "real")
	if err := os.Mkdir(real, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, filepath.Join(dir, "via-link")); err != nil {
		t.Fatal(err)
	}
	if out, code := write(filepath.Join(dir, "via-link"), "in.txt", []byte("in"), false); code != 0 {
		t.Fatalf("write through a symlinked directory: exit %d, %s", code, out)
	}
	if got, _ := os.ReadFile(filepath.Join(real, "in.txt")); string(got) != "in" {
		t.Errorf("real/in.txt = %q", got)
	}

	// A symlink at the file's name: kept without overwrite, replaced (not
	// followed) with it.
	target := filepath.Join(dir, "target.txt")
	if err := os.WriteFile(target, []byte("target"), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link.txt")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if _, code := write(dir, "link.txt", []byte("new"), false); code != uploadExitExists {
		t.Errorf("write over a symlink without overwrite: exit %d, want %d", code, uploadExitExists)
	}
	if fi, err := os.Lstat(link); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Errorf("the symlink went: %v", err)
	}
	if out, code := write(dir, "link.txt", []byte("new"), true); code != 0 {
		t.Fatalf("write over a symlink with overwrite: exit %d, %s", code, out)
	}
	if fi, _ := os.Lstat(link); fi.Mode()&os.ModeSymlink != 0 {
		t.Error("the symlink is still there")
	}
	if got, _ := os.ReadFile(target); string(got) != "target" {
		t.Errorf("the symlink was followed: target.txt = %q", got)
	}
	// A symlink to a directory is a directory's name.
	if err := os.Symlink(real, filepath.Join(dir, "dirlink")); err != nil {
		t.Fatal(err)
	}
	if _, code := write(dir, "dirlink", []byte("x"), true); code != uploadExitIsDir {
		t.Errorf("write over a symlink to a directory: exit %d, want %d", code, uploadExitIsDir)
	}

	// A symlink planted at the temporary name is never written through.
	victim := filepath.Join(dir, "victim.txt")
	if err := os.WriteFile(victim, []byte("victim"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, filepath.Join(dir, tmp)); err != nil {
		t.Fatal(err)
	}
	if _, code := run(uploadCheckScript, nil, dir, "fresh.txt", "0", tmp); code != uploadExitNoCreate {
		t.Errorf("check with a symlink at the temporary name: exit %d, want %d", code, uploadExitNoCreate)
	}
	if _, code := write(dir, "fresh.txt", []byte("evil"), false); code != uploadExitWrite {
		t.Errorf("write with a symlink at the temporary name: exit %d, want %d", code, uploadExitWrite)
	}
	if got, _ := os.ReadFile(victim); string(got) != "victim" {
		t.Errorf("victim.txt = %q, written through the symlink", got)
	}
	_ = os.Remove(filepath.Join(dir, tmp))
	noTempLeft(t, dir)
}

// A file an upload replaces keeps its mode, so a script stays
// executable and a private file private, and its owner when the container
// user may give it (root may; another user's file becomes the user's).
func TestUploadScripts_ReplacingAFileKeepsItsMode(t *testing.T) {
	t.Parallel()
	run := shRunner(t)
	if exec.Command("stat", "-L", "-c", "%a", "/").Run() != nil {
		t.Skip("this stat has no -c (BSD stat); BusyBox and GNU stat have it")
	}
	dir := t.TempDir()
	const tmp = ".kubeglass-upload-test"
	content := []byte("#!/bin/sh\necho new\n")
	size := strconv.Itoa(len(content))
	ways := map[string][]byte{"cat": content}
	if _, err := exec.LookPath("tar"); err == nil {
		var archive bytes.Buffer
		if err := writeTarFile(&archive, tmp, int64(len(content)), bytes.NewReader(content)); err != nil {
			t.Fatal(err)
		}
		ways["tar"] = archive.Bytes()
	}
	root := os.Geteuid() == 0
	for via, stdin := range ways {
		for _, mode := range []os.FileMode{0o755, 0o600, 0o640, 0o750 | os.ModeSetuid} {
			file := filepath.Join(dir, "entrypoint.sh")
			if err := os.WriteFile(file, []byte("old"), 0o600); err != nil {
				t.Fatal(err)
			}
			if root {
				if err := os.Chown(file, 1234, 5678); err != nil {
					t.Fatal(err)
				}
			}
			// After the chown, which clears setuid.
			if err := os.Chmod(file, mode); err != nil {
				t.Fatal(err)
			}
			if out, code := run(uploadWriteScript, stdin, dir, "entrypoint.sh", tmp, via, "1", size); code != 0 {
				t.Fatalf("%s over a %v file: exit %d, %s", via, mode, code, out)
			}
			fi, err := os.Stat(file)
			if err != nil {
				t.Fatal(err)
			}
			if got, _ := os.ReadFile(file); !bytes.Equal(got, content) {
				t.Errorf("%s over a %v file: it holds %q", via, mode, got)
			}
			if got := fi.Mode() & (os.ModePerm | os.ModeSetuid); got != mode&(os.ModePerm|os.ModeSetuid) {
				t.Errorf("%s over a %v file: mode %v", via, mode, got)
			}
			if owner, _ := exec.Command("stat", "-c", "%u:%g", file).Output(); root && strings.TrimSpace(string(owner)) != "1234:5678" {
				t.Errorf("%s over a file of 1234:5678: owned by %s", via, owner)
			}
		}
	}

	// Through a symlink at its name, the file takes the target's mode; the
	// target is left as it was.
	target := filepath.Join(dir, "target.sh")
	if err := os.WriteFile(target, []byte("target"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(target, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "run.sh")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if out, code := run(uploadWriteScript, content, dir, "run.sh", tmp, "cat", "1", size); code != 0 {
		t.Fatalf("over a symlink: exit %d, %s", code, out)
	}
	if fi, err := os.Lstat(link); err != nil || fi.Mode() != 0o700 {
		t.Errorf("over a symlink to a 0700 file: %v, %v", fi.Mode(), err)
	}
	if got, _ := os.ReadFile(target); string(got) != "target" {
		t.Errorf("target.sh = %q", got)
	}
	noTempLeft(t, dir)
}

// Two uploads of one name without overwrite: one gets it, the other a
// 409, however close together they finish.
func TestUploadScripts_ConcurrentUploadsOfOneName(t *testing.T) {
	t.Parallel()
	run := shRunner(t)
	dir := t.TempDir()
	for round := range 10 {
		name := fmt.Sprintf("race-%d.txt", round)
		codes := make([]int, 2)
		var wg sync.WaitGroup
		for i := range 2 {
			wg.Go(func() {
				content := []byte(fmt.Sprintf("writer %d", i))
				_, codes[i] = run(uploadWriteScript, content, dir, name, fmt.Sprintf(".kubeglass-upload-%d-%d", round, i), "cat", "0", strconv.Itoa(len(content)))
			})
		}
		wg.Wait()
		won := 0
		for i, code := range codes {
			switch code {
			case 0:
				won++
				if got, _ := os.ReadFile(filepath.Join(dir, name)); string(got) != fmt.Sprintf("writer %d", i) {
					t.Errorf("round %d: %s holds %q, not the winner's", round, name, got)
				}
			case uploadExitExists:
			default:
				t.Errorf("round %d: writer %d exit %d", round, i, code)
			}
		}
		if won != 1 {
			t.Errorf("round %d: %d writers got the name, want 1 (exit codes %v)", round, won, codes)
		}
	}
	noTempLeft(t, dir)
}

// countingReader counts what was read of r.
type countingReader struct {
	r io.Reader
	n atomic.Int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n.Add(int64(n))
	return n, err
}

// Until the check has passed, at most preStreamDrain of the body is read:
// a client the check refuses can't make the server read 256 MiB.
func TestUpload_RefusedBeforeTheStreamReadsLittle(t *testing.T) {
	t.Parallel()
	for name, check := range map[string]execResult{
		"exists":        {code: uploadExitExists},
		"no permission": {err: errors.New(`pods "web-1" is forbidden: User "viewer" cannot create resource "pods/exec"`)},
	} {
		body := &countingReader{r: bytes.NewReader(make([]byte, 8<<20))}
		req := httptest.NewRequest(http.MethodPost, uploadPath("/tmp", "a.txt"), body)
		req.ContentLength = 8 << 20
		rec := httptest.NewRecorder()
		uploadRouter(t, &fakeContainer{check: check}).ServeHTTP(rec, req)
		if rec.Code != http.StatusConflict && rec.Code != http.StatusForbidden {
			t.Errorf("%s: status %d, want the check's refusal", name, rec.Code)
		}
		if n := body.n.Load(); n > preStreamDrain {
			t.Errorf("%s: read %d bytes of the body, want at most %d", name, n, preStreamDrain)
		}
	}
}

// The executor behaves as client-go's: stdin is copied on its own
// goroutine, which the call doesn't wait for. A command that ends before
// reading its stdin, or halfway, leaves the handler to read the rest of
// the body alone, in cat mode and in tar mode (where writeTarFile is
// stopped by closing its pipe).
func TestUpload_CommandEndsBeforeItsInput(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"cat", "tar"} {
		for _, readFirst := range []int{0, 4096} {
			h, r := testAPIRouter(t)
			stdinDone := make(chan struct{})
			h.newPodExecutor = func(_, _ string, opts *corev1.PodExecOptions) (remotecommand.Executor, error) {
				if opts.Command[2] == uploadCheckScript {
					return &clientGoExecutor{command: func(_ context.Context, _ io.Reader, stdout, _ io.Writer) error {
						_, _ = io.WriteString(stdout, mode+"\n")
						return nil
					}}, nil
				}
				return &clientGoExecutor{stdinDone: stdinDone, command: func(_ context.Context, stdin io.Reader, _, stderr io.Writer) error {
					_, _ = io.CopyN(io.Discard, stdin, int64(readFirst))
					_, _ = io.WriteString(stderr, "cat: write error: No space left on device")
					return utilexec.CodeExitError{Err: errors.New("command terminated with exit code 8"), Code: uploadExitWrite}
				}}, nil
			}
			body := &countingReader{r: bytes.NewReader(make([]byte, 2<<20))}
			req := httptest.NewRequest(http.MethodPost, uploadPath("/tmp", "big.bin"), body)
			req.ContentLength = 2 << 20
			rec := httptest.NewRecorder()
			r.ServeHTTP(rec, req)
			if rec.Code != http.StatusInsufficientStorage {
				t.Errorf("%s, %d read: status %d, want 507; %s", mode, readFirst, rec.Code, rec.Body.String())
			}
			// Past the check, the browser still sending gets its answer.
			if n := body.n.Load(); n != 2<<20 {
				t.Errorf("%s, %d read: read %d of the body, want all of it", mode, readFirst, n)
			}
			select {
			case <-stdinDone:
			case <-time.After(5 * time.Second):
				t.Errorf("%s, %d read: the stdin goroutine is still running", mode, readFirst)
			}
		}
	}
}

// slowReader returns its data a little at a time.
type slowReader struct {
	data  []byte
	pause time.Duration
}

func (s *slowReader) Read(p []byte) (int, error) {
	if len(s.data) == 0 {
		return 0, io.EOF
	}
	time.Sleep(s.pause)
	n := copy(p[:min(len(p), 1024)], s.data)
	s.data = s.data[n:]
	return n, nil
}

// A body that arrives slowly, and one that breaks off, through the audit
// middleware as the server has it, in both modes.
func TestUpload_SlowAndBrokenBodies(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"cat", "tar"} {
		c := &fakeContainer{check: execResult{stdout: mode + "\n"}}
		content := bytes.Repeat([]byte("slow"), 2048)
		req := httptest.NewRequest(http.MethodPost, uploadPath("/tmp", "slow.txt"), &slowReader{data: content, pause: time.Millisecond})
		req.ContentLength = int64(len(content))
		rec := httptest.NewRecorder()
		ring := audit.NewRing(4)
		audit.Middleware(audit.NewAuditor(zerolog.Nop()).WithRing(ring))(uploadRouter(t, c)).ServeHTTP(rec, req)
		requireStatus(t, rec, http.StatusCreated)
		got := c.stdin
		if mode == "tar" {
			tr := tar.NewReader(bytes.NewReader(c.stdin))
			if _, err := tr.Next(); err != nil {
				t.Fatalf("tar: %v", err)
			}
			got, _ = io.ReadAll(tr)
		}
		if !bytes.Equal(got, content) {
			t.Errorf("%s: the command got %d bytes, want %d", mode, len(got), len(content))
		}

		// The client went away halfway.
		broken := io.MultiReader(bytes.NewReader(content[:1000]), failingBody{errors.New("connection reset by peer")})
		req = httptest.NewRequest(http.MethodPost, uploadPath("/tmp", "broken.txt"), broken)
		req.ContentLength = int64(len(content))
		rec = httptest.NewRecorder()
		audit.Middleware(audit.NewAuditor(zerolog.Nop()).WithRing(ring))(uploadRouter(t, &fakeContainer{check: execResult{stdout: mode + "\n"}})).ServeHTTP(rec, req)
		requireStatus(t, rec, http.StatusBadRequest)
		events := ring.Recent(0)
		if last := events[len(events)-1]; last.Result != audit.ResultFailure || last.Details["file"] != "/tmp/broken.txt" {
			t.Errorf("%s: the broken upload was audited as %s %q", mode, last.Result, last.Details["file"])
		}
	}
}

// failingBody is a body that breaks off with err.
type failingBody struct{ err error }

func (f failingBody) Read([]byte) (int, error) { return 0, f.err }
