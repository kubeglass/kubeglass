// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Uploading a file into a running container (handleUploadPodFile). The
// request body is the file. It streams into the container through the
// exec API, as the signed-in user, without being held in memory: as a tar
// archive into `tar -x` when the image has tar, and as it is into `cat`
// when it doesn't. Either writes a hidden temporary file in the target
// directory, which is moved over the file's name once all of it has
// arrived, so an upload that stops halfway leaves nothing behind and
// doesn't replace the file it would have overwritten.

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/tools/remotecommand"
	"k8s.io/client-go/util/exec"

	"github.com/kubeglass/kubeglass/internal/audit"
)

const (
	// FileUploadPattern is the upload route. The server exempts it from the
	// API's body limit and request timeout; MaxUploadBytes and
	// FileTransferTimeout apply instead.
	FileUploadPattern = "POST /api/v1/namespaces/{namespace}/pods/{pod}/files/upload"
	// MaxUploadBytes is the largest file an upload takes.
	MaxUploadBytes = 256 << 20
	// preStreamDrain is the most of an upload's body read before its check
	// has passed (handleUploadPodFile).
	preStreamDrain = 1 << 20
	// maxUploadNameBytes is the longest file name most filesystems allow.
	maxUploadNameBytes = 255
)

// The upload scripts' exit codes, for writeUploadError.
const (
	uploadExitNoDir    = 3  // cd into the directory failed
	uploadExitIsDir    = 4  // a directory has the file's name
	uploadExitExists   = 5  // the file exists and overwrite wasn't asked for
	uploadExitNoTools  = 6  // no mv, wc or rm, or neither tar nor cat
	uploadExitNoCreate = 7  // the temporary file can't be created
	uploadExitWrite    = 8  // tar or cat failed
	uploadExitMove     = 9  // mv failed
	uploadExitShort    = 10 // fewer bytes arrived than the request said
)

// Both scripts start with set -C (noclobber): a redirect creates its file
// with O_EXCL, so a symlink planted at the temporary name is never
// followed.

// uploadCheckScript runs before any of the file is sent: in directory $1,
// may file $2 be written (overwriting it when $3 is 1), using temporary
// file $4? It prints "tar" or "cat", the way the file can be sent. The
// test file is made with true, not ":": a redirection that fails on a
// special built-in like ":" ends the shell before "|| exit 7".
const uploadCheckScript = `set -C
cd -- "$1" || exit 3
[ -d "$2" ] && exit 4
if [ "$3" != 1 ] && { [ -e "$2" ] || [ -L "$2" ]; }; then exit 5; fi
for c in mv wc rm; do command -v "$c" >/dev/null 2>&1 || exit 6; done
true > "$4" || exit 7
rm -f -- "$4"
if command -v tar >/dev/null 2>&1; then echo tar
elif command -v cat >/dev/null 2>&1; then echo cat
else exit 6; fi`

// uploadWriteScript writes stdin to temporary file $3 in directory $1,
// unpacking it with tar when $4 is "tar", checks that it has $6 bytes and
// moves it to $2. Over an existing file only when $5 is 1, and then the
// file keeps the mode it had (stat -c, which BusyBox and GNU stat have),
// and its owner when the container user may give it one; chown goes
// first, since it can clear the setuid bits chmod sets. Otherwise it
// links the file to its name, which fails if the name is taken, however
// close another upload of the same name is, and uses mv -n where the
// filesystem has no hard links.
const uploadWriteScript = `set -C
cd -- "$1" || exit 3
if [ "$4" = tar ]; then tar -x -o -f - || { rm -f -- "$3"; exit 8; }
else cat > "$3" || { rm -f -- "$3"; exit 8; }; fi
s=$(wc -c < "$3") && [ $s -eq "$6" ] || { rm -f -- "$3"; exit 10; }
[ -d "$2" ] && { rm -f -- "$3"; exit 4; }
if [ "$5" = 1 ]; then
  if [ -f "$2" ] && a=$(stat -L -c '%u:%g %a' -- "$2" 2>/dev/null); then
    chown -- "${a% *}" "$3" 2>/dev/null
    chmod -- "${a#* }" "$3" 2>/dev/null
  fi
  mv -f -- "$3" "$2" || { rm -f -- "$3"; exit 9; }
elif ln -- "$3" "$2" 2>/dev/null; then
  rm -f -- "$3"
elif [ -e "$2" ] || [ -L "$2" ]; then
  rm -f -- "$3"; exit 5
else
  mv -n -- "$3" "$2" 2>/dev/null
  if [ -e "$3" ]; then
    rm -f -- "$3"
    if [ -e "$2" ] || [ -L "$2" ]; then exit 5; fi
    exit 9
  fi
fi`

// PodFileUpload is the answer to an upload.
type PodFileUpload struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// handleUploadPodFile writes the request body to a file in a container.
//
//	POST /api/v1/namespaces/{namespace}/pods/{pod}/files/upload?container=<c>&path=<directory>&name=<file>[&overwrite=true][&check=true]
//
// The body is the file's bytes, with a Content-Length of at most
// MaxUploadBytes (413 beyond it, 411 without one). The file goes into the
// directory path as name, which can't contain "/" (validateUploadName). Without
// overwrite=true an existing file is a 409. It answers 201 with the file's
// path, size and SHA-256.
//
// With check=true and no body it only checks, answering 204 or the error
// the upload would get (no shell, a missing or read-only directory, a
// file that exists), so a client learns that before it sends the file.
func (h *Handler) handleUploadPodFile(w http.ResponseWriter, r *http.Request) {
	check := r.URL.Query().Get("check") == "true"
	switch {
	case check && r.ContentLength != 0:
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "A check sends no file.")
		return
	case r.ContentLength > MaxUploadBytes:
		writeError(w, r, http.StatusRequestEntityTooLarge, ErrCodeBodyTooLarge,
			fmt.Sprintf("The file is larger than %d MiB, the most an upload takes.", MaxUploadBytes>>20))
		return
	case r.ContentLength < 0:
		writeError(w, r, http.StatusLengthRequired, ErrCodeBadRequest, "An upload needs a Content-Length.")
		return
	}
	body := http.MaxBytesReader(w, r.Body, MaxUploadBytes)
	// What the browser is still sending is read before the answer goes, or
	// it may never see the answer: all of it once the check has passed,
	// and before that at most preStreamDrain, after which net/http closes
	// the connection. A client the check refuses can't hold one open.
	streaming, drained := false, false
	drain := func() {
		if drained {
			return
		}
		drained = true
		if streaming {
			_, _ = io.Copy(io.Discard, body)
		} else {
			_, _ = io.CopyN(io.Discard, body, preStreamDrain)
		}
	}
	defer drain()
	target, ok := h.podFileTarget(w, r)
	if !ok {
		return
	}
	name := r.URL.Query().Get("name")
	if err := validateUploadName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, "invalid file name: "+err.Error())
		return
	}
	overwrite := r.URL.Query().Get("overwrite") == "true"
	filePath := path.Join(target.path, name)
	audit.Note(r.Context(), "container", target.container)
	audit.Note(r.Context(), "file", filePath)
	audit.Note(r.Context(), "size_bytes", strconv.FormatInt(r.ContentLength, 10))
	release, ok := h.takeTransferSlot(w, r)
	if !ok {
		return
	}
	// The slot is held while the rest of the body is read.
	defer func() { drain(); release() }()

	tmp, err := uploadTempName()
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, ErrCodeInternalError, "Couldn't name the temporary file.")
		return
	}
	var out bytes.Buffer
	stderr, err := h.execInPod(r, target, uploadCheckCommand(target.path, name, tmp, overwrite), &out, 64)
	if err != nil {
		writeUploadError(w, r, err, stderr, target.path, name)
		return
	}
	mode := strings.TrimSpace(out.String())
	if mode != "tar" && mode != "cat" {
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeInternalError, "Couldn't check the directory in the container", out.String())
		return
	}
	if check {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	// The check passed: the user may run commands in the pod, and the
	// file can go where it should. Only now does the body get the time a
	// large file needs to arrive, instead of the server's read timeout.
	streaming = true
	deadline := time.Now().Add(FileTransferTimeout)
	if err := http.NewResponseController(w).SetReadDeadline(deadline); err != nil {
		h.logger.Debug().Err(err).Msg("An upload keeps the server's read timeout")
	}
	ctx, cancel := context.WithDeadline(r.Context(), deadline)
	defer cancel()

	src := newUploadBody(body)
	stderr, err = h.streamUpload(ctx, r, target, uploadWriteCommand(target.path, name, tmp, mode, overwrite, r.ContentLength), mode, tmp, r.ContentLength, src)
	if n, readErr := src.stop(); readErr != nil || (err == nil && n != r.ContentLength) {
		writeError(w, r, http.StatusBadRequest, ErrCodeReadError, "The upload stopped before all of the file arrived.")
		return
	}
	if err != nil {
		writeUploadError(w, r, err, stderr, target.path, name)
		return
	}
	sum := hex.EncodeToString(src.hash.Sum(nil))
	audit.Note(r.Context(), "sha256", sum)
	userID, _ := getUserFromContext(r)
	h.logger.Info().Str("user", userID).Str("namespace", target.namespace).Str("pod", target.pod).
		Str("container", target.container).Str("path", filePath).Int64("size", r.ContentLength).Str("sha256", sum).Str("via", mode).
		Msg("Uploaded a file to a pod container")
	writeJSON(w, http.StatusCreated, Response{Data: PodFileUpload{Path: filePath, Size: r.ContentLength, SHA256: sum}})
}

// validateUploadName checks that name is one path segment, so the file
// stays in the target directory, and that it reads as what it is: UTF-8
// without control characters or the ones that reorder text (U+202E would
// show "gpj.exe" as "exe.jpg").
func validateUploadName(name string) error {
	switch {
	case name == "":
		return errors.New("it is empty")
	case len(name) > maxUploadNameBytes:
		return fmt.Errorf("it is longer than %d bytes", maxUploadNameBytes)
	case !utf8.ValidString(name):
		return errors.New("it isn't UTF-8")
	case name == "." || name == "..":
		return fmt.Errorf("%q names a directory", name)
	case strings.Contains(name, "/"):
		return errors.New(`it contains "/"`)
	}
	for _, c := range name {
		if unicode.IsControl(c) || unicode.Is(unicode.Bidi_Control, c) {
			return fmt.Errorf("it contains the control character %U", c)
		}
	}
	return nil
}

// uploadTempName is a hidden name for the file while it arrives.
func uploadTempName() (string, error) {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return ".kubeglass-upload-" + hex.EncodeToString(b), nil
}

func shellFlag(on bool) string {
	if on {
		return "1"
	}
	return "0"
}

// uploadCheckCommand runs uploadCheckScript. The names are arguments, so
// the shell never reads them as code.
func uploadCheckCommand(dir, name, tmp string, overwrite bool) []string {
	return []string{"sh", "-c", uploadCheckScript, "sh", dir, name, shellFlag(overwrite), tmp}
}

// uploadWriteCommand runs uploadWriteScript.
func uploadWriteCommand(dir, name, tmp, mode string, overwrite bool, size int64) []string {
	return []string{"sh", "-c", uploadWriteScript, "sh", dir, name, tmp, mode, shellFlag(overwrite), strconv.FormatInt(size, 10)}
}

// streamUpload runs cmd with size bytes of src on its stdin, until ctx
// ends: as they are for cat, or as a tar archive holding them as tmp. It
// returns what cmd wrote to stderr.
func (h *Handler) streamUpload(ctx context.Context, r *http.Request, t podFileTarget, cmd []string, mode, tmp string, size int64, src io.Reader) (string, error) {
	executor, err := h.podExecutor(r, t.namespace, t.pod, &corev1.PodExecOptions{
		Container: t.container, Command: cmd, Stdin: true, Stdout: true, Stderr: true,
	})
	if err != nil {
		return "", err
	}
	stdin := src
	if mode == "tar" {
		pr, pw := io.Pipe()
		var wg sync.WaitGroup
		wg.Go(func() { _ = pw.CloseWithError(writeTarFile(pw, tmp, size, src)) })
		// The exec API may stop reading before the archive ends (the
		// command failed): closing the pipe ends writeTarFile.
		defer func() { _ = pr.Close(); wg.Wait() }()
		stdin = pr
	}
	stderr := &limitedBuffer{max: 16 << 10}
	errW := &syncWriter{w: stderr}
	err = executor.StreamWithContext(ctx, remotecommand.StreamOptions{Stdin: stdin, Stdout: io.Discard, Stderr: errW})
	errW.close()
	return stderr.String(), err
}

// writeTarFile writes a tar archive with one file, name, of size bytes from src.
func writeTarFile(w io.Writer, name string, size int64, src io.Reader) error {
	tw := tar.NewWriter(w)
	hdr := &tar.Header{
		Typeflag: tar.TypeReg,
		Name:     name,
		Mode:     0o644,
		Size:     size,
		ModTime:  time.Now().Truncate(time.Second),
		Format:   tar.FormatUSTAR,
	}
	if err := tw.WriteHeader(hdr); err != nil {
		return err
	}
	if _, err := io.CopyN(tw, src, size); err != nil {
		return err
	}
	return tw.Close()
}

// uploadBody hands the request body to the exec stream until stop. The
// exec API reads stdin on a goroutine of its own, which can still be
// reading when the command has ended; after stop it reads nothing more,
// so the handler can read what is left of the body itself.
type uploadBody struct {
	mu      sync.Mutex
	r       io.Reader
	n       int64
	hash    hash.Hash // of what was read, for the audit log
	err     error     // a read error other than the end of the body
	stopped bool
}

func newUploadBody(r io.Reader) *uploadBody {
	return &uploadBody{r: r, hash: sha256.New()}
}

func (b *uploadBody) Read(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stopped {
		return 0, io.EOF
	}
	n, err := b.r.Read(p)
	b.n += int64(n)
	b.hash.Write(p[:n])
	if err != nil && !errors.Is(err, io.EOF) {
		b.err = err
	}
	return n, err
}

// stop ends the reads and says how many bytes were read, and the read
// error if the body broke off.
func (b *uploadBody) stop() (int64, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.stopped = true
	return b.n, b.err
}

// writeUploadError turns a failed upload check or write into a message a
// user can act on.
func writeUploadError(w http.ResponseWriter, r *http.Request, err error, stderr, dir, name string) {
	msg := strings.TrimSpace(stderr)
	if noShell(err, msg) {
		writeError(w, r, http.StatusUnprocessableEntity, ErrCodeBadRequest,
			"This container has no shell (for example a distroless image), so files can't be uploaded to it.")
		return
	}
	if execForbidden(err) {
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"You may not run commands in this pod, which an upload needs (create on pods/exec).")
		return
	}
	if execRefused(err) {
		formatResourceError(w, r, err, "pods", r.PathValue("pod"))
		return
	}
	var code exec.CodeExitError
	if !errors.As(err, &code) {
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeInternalError, "Could not run a command in the container", strings.TrimSpace(err.Error()+" "+msg))
		return
	}
	switch code.Code {
	case uploadExitNoDir:
		switch {
		case strings.Contains(msg, "Permission denied"):
			writeError(w, r, http.StatusForbidden, ErrCodeForbidden, "The container user can't open "+dir+".")
		case strings.Contains(msg, "Not a directory"):
			writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, dir+" is not a directory.")
		default:
			writeError(w, r, http.StatusNotFound, ErrCodeNotFound, dir+" does not exist in the container.")
		}
	case uploadExitIsDir:
		writeError(w, r, http.StatusConflict, ErrCodeConflict, "There is a directory named "+name+" in "+dir+". Rename the file to upload it.")
	case uploadExitExists:
		writeError(w, r, http.StatusConflict, ErrCodeAlreadyExists, name+" already exists in "+dir+".")
	case uploadExitNoTools:
		writeError(w, r, http.StatusUnprocessableEntity, ErrCodeBadRequest,
			"This image lacks the tools an upload uses (tar or cat, and mv, wc and rm), so files can't be uploaded to it.")
	case uploadExitNoCreate, uploadExitWrite, uploadExitMove:
		writeWriteError(w, r, msg, dir)
	case uploadExitShort:
		writeError(w, r, http.StatusBadRequest, ErrCodeReadError, "The upload stopped before all of the file arrived.")
	default:
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeInternalError, "Could not write the file in the container", strings.TrimSpace(err.Error()+" "+msg))
	}
}

// writeWriteError explains why the container couldn't write a file in dir.
func writeWriteError(w http.ResponseWriter, r *http.Request, msg, dir string) {
	switch {
	case strings.Contains(msg, "Read-only file system"):
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden, dir+" is on a read-only filesystem.")
	case strings.Contains(msg, "Permission denied"):
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden, "The container user may not write to "+dir+".")
	case strings.Contains(msg, "No space left"), strings.Contains(msg, "Disk quota exceeded"):
		writeError(w, r, http.StatusInsufficientStorage, ErrCodeBadRequest, "The container's filesystem has no room for the file.")
	case strings.Contains(strings.ToLower(msg), "nonexistent"), strings.Contains(msg, "No such file or directory"):
		// A directory that refuses new files as if it weren't there, as
		// /proc does: "can't create …: nonexistent directory" (BusyBox),
		// "Directory nonexistent" (dash).
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound, dir+" doesn't take new files: the container says the directory doesn't exist.")
	default:
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeInternalError, "Could not write the file in the container", msg)
	}
}

// noShell reports an exec that failed because the image has no sh.
func noShell(err error, stderr string) bool {
	combined := err.Error() + " " + stderr
	return strings.Contains(combined, "executable file not found") || strings.Contains(combined, "no such file or directory: unknown") ||
		strings.Contains(combined, "exit code 127")
}

// execForbidden reports an exec the API server refused: RBAC doesn't allow
// the user create on pods/exec there.
func execForbidden(err error) bool {
	s := err.Error()
	return strings.Contains(s, "forbidden") && strings.Contains(s, "pods/exec")
}
