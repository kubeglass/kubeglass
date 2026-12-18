// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/tools/remotecommand"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

const (
	// maxListedFiles caps a directory listing.
	maxListedFiles = 2000
	// maxPreviewBytes is the largest file shown in the browser.
	maxPreviewBytes = 1 << 20
	// podExecTimeout bounds listing and preview commands.
	podExecTimeout = 20 * time.Second
)

// PodFileEntry is one entry in a directory listing.
type PodFileEntry struct {
	Name        string    `json:"name"`
	Path        string    `json:"path"`
	Type        string    `json:"type"` // "file", "directory" or "symlink"
	Size        int64     `json:"size"`
	Permissions string    `json:"permissions"`
	Owner       string    `json:"owner"`
	Group       string    `json:"group"`
	ModifiedAt  time.Time `json:"modifiedAt"`
	Target      string    `json:"target,omitempty"`
}

// listScript lists the directory given as $1: "total|N" with how many
// entries it holds, counted by the shell itself, then a `stat` line for
// each of the first maxListedFiles by name, then "->./name" and the
// target on the next line for its symlinks. One find runs stat for all the
// entries and another readlink for the symlinks, so a directory of a few
// thousand entries lists in a second: a stat per entry took 20 seconds and
// more on a busy node. Targets are read for the listed symlinks only. Without a find that takes -exec {} +, it falls back
// to a stat per entry, stopping at maxListedFiles. It needs only a POSIX
// shell, stat, sort, head and readlink, so it works with both BusyBox and
// GNU coreutils.
var listScript = strings.ReplaceAll(`cd -- "$1" || exit 2
n=0
for f in .* *; do
  case $f in .|..) continue ;; esac
  [ -e "$f" ] || [ -L "$f" ] || continue
  n=$((n+1))
done
echo "total|$n"
[ "$n" -gt 0 ] || exit 0
if find . -maxdepth 0 -exec true {} + >/dev/null 2>&1; then
  listed=$(find . -mindepth 1 -maxdepth 1 -exec stat -c '%F|%s|%A|%U|%G|%Y|%n' -- {} + 2>/dev/null | LC_ALL=C sort -t '|' -k 7 | head -n MAX)
  printf '%s\n' "$listed"
  printf '%s\n' "$listed" | while IFS= read -r line; do
    case $line in
      'symbolic link|'*) f=${line#*|*|*|*|*|*|}; printf -- '->%s\n%s\n' "$f" "$(readlink -- "$f")" ;;
    esac
  done
else
  i=0
  for f in .* *; do
    case $f in .|..) continue ;; esac
    [ -e "$f" ] || [ -L "$f" ] || continue
    i=$((i+1))
    [ "$i" -le MAX ] || break
    stat -c '%F|%s|%A|%U|%G|%Y|%n' -- "./$f"
    if [ -L "$f" ]; then printf -- '->./%s\n%s\n' "$f" "$(readlink -- "$f")"; fi
  done
fi
exit 0`, "MAX", strconv.Itoa(maxListedFiles))

// GET /api/v1/namespaces/{namespace}/pods/{pod}/files?container=<c>&path=<dir>
func (h *Handler) handleListPodFiles(w http.ResponseWriter, r *http.Request) {
	target, ok := h.podFileTarget(w, r)
	if !ok {
		return
	}
	var out bytes.Buffer
	stderr, err := h.execInPod(r, target, []string{"sh", "-c", listScript, "sh", target.path}, &out, 4<<20)
	if errors.Is(err, context.DeadlineExceeded) {
		writeError(w, r, http.StatusGatewayTimeout, ErrCodeTimeout,
			fmt.Sprintf("Listing this folder took longer than %d seconds, so KubeGlass stopped waiting. A folder of very many entries on a busy node can take that long; open one inside it, or list it with kubectl exec.", int(podExecTimeout.Seconds())))
		return
	}
	if err != nil {
		writePodExecError(w, r, err, stderr, target.path)
		return
	}
	// meta.total is how many entries the directory holds; the view says
	// when it lists only the first maxListedFiles.
	entries, total := parseFileListing(out.String(), target.path)
	writeJSON(w, http.StatusOK, Response{Data: entries, Meta: &ResponseMeta{Total: total}})
}

// PodFileContent is the response of the file preview endpoint.
type PodFileContent struct {
	Content string `json:"content"`
	Size    int    `json:"size"`
}

// GET /api/v1/namespaces/{namespace}/pods/{pod}/files/content?container=<c>&path=<file>
//
// Returns text files up to maxPreviewBytes. Larger or binary files must be
// downloaded instead.
func (h *Handler) handleReadPodFile(w http.ResponseWriter, r *http.Request) {
	target, ok := h.podFileTarget(w, r)
	if !ok {
		return
	}
	var out bytes.Buffer
	limit := strconv.Itoa(maxPreviewBytes + 1)
	stderr, err := h.execInPod(r, target, []string{"head", "-c", limit, "--", target.path}, &out, maxPreviewBytes+1)
	if errors.Is(err, context.DeadlineExceeded) {
		// A pipe or a slow mount; asking again takes as long (the UI
		// doesn't, for 504 timeout).
		writeError(w, r, http.StatusGatewayTimeout, ErrCodeTimeout,
			fmt.Sprintf("Reading this file took longer than %d seconds, so KubeGlass stopped waiting. A pipe or a device file can wait for data without end, and a download of it would wait the same way: read it with kubectl exec and a command that stops, such as head -c 4096. A file on a slow mount you can download instead.", int(podExecTimeout.Seconds())))
		return
	}
	if err != nil {
		writePodExecError(w, r, err, stderr, target.path)
		return
	}
	data := out.Bytes()
	if len(data) > maxPreviewBytes {
		writeError(w, r, http.StatusRequestEntityTooLarge, ErrCodeBodyTooLarge,
			"This file is larger than 1 MiB. Download it instead.")
		return
	}
	if bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data) {
		writeError(w, r, http.StatusUnsupportedMediaType, ErrCodeBadRequest,
			"This is a binary file. Download it instead.")
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: PodFileContent{Content: string(data), Size: len(data)}})
}

type podFileTarget struct {
	namespace, pod, container, path string
}

// podFileTarget validates the pod, container and path of a file request.
func (h *Handler) podFileTarget(w http.ResponseWriter, r *http.Request) (podFileTarget, bool) {
	t := podFileTarget{namespace: r.PathValue("namespace"), pod: r.PathValue("pod"), container: r.URL.Query().Get("container")}
	if err := validateK8sNamespace(t.namespace); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
		return t, false
	}
	if err := validateResourceName(t.pod); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidName, err.Error())
		return t, false
	}
	if t.container == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "container is required")
		return t, false
	}
	p, err := validateFilePath(r.URL.Query().Get("path"))
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "invalid path: "+err.Error())
		return t, false
	}
	t.path = p
	return t, true
}

// errOutputLimit means the command wrote more than the caller wanted.
var errOutputLimit = errors.New("output limit reached")

// cappedWriter stops accepting data after max bytes.
type cappedWriter struct {
	buf *bytes.Buffer
	max int
}

func (c *cappedWriter) Write(p []byte) (int, error) {
	if room := c.max - c.buf.Len(); len(p) > room {
		c.buf.Write(p[:max(room, 0)])
		return 0, errOutputLimit
	}
	return c.buf.Write(p)
}

// errOutputClosed is what a command's output gets once its caller stopped
// reading it.
var errOutputClosed = errors.New("the command's output is no longer read")

// syncWriter passes a command's output to w until close. The exec API
// writes output on goroutines of its own, which StreamWithContext doesn't
// wait for when its context ends, so a caller closes the writer before it
// reads what was written.
type syncWriter struct {
	mu     sync.Mutex
	w      io.Writer
	closed bool
}

func (s *syncWriter) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return 0, errOutputClosed
	}
	return s.w.Write(p)
}

// close waits for a write in progress and refuses the ones after it.
func (s *syncWriter) close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
}

// podExecutor prepares a command in a pod, run as the request's user so
// their RBAC for pods/exec applies. An exec the API server refuses fails
// with its Status (k8s.NewExecutor).
func (h *Handler) podExecutor(r *http.Request, namespace, pod string, opts *corev1.PodExecOptions) (remotecommand.Executor, error) {
	if h.newPodExecutor != nil {
		return h.newPodExecutor(namespace, pod, opts)
	}
	clients := h.kubeManager.Request(r.Context())
	req := clients.Clientset.CoreV1().RESTClient().Post().
		Resource("pods").Namespace(namespace).Name(pod).SubResource("exec").
		VersionedParams(opts, scheme.ParameterCodec)
	return k8s.NewExecutor(clients.Config, req.URL())
}

// execRefused reports an exec the API server refused with a client error,
// such as a pod that is gone (k8s.NewExecutor).
func execRefused(err error) bool {
	var status apierrors.APIStatus
	if !errors.As(err, &status) {
		return false
	}
	code := status.Status().Code
	return code >= 400 && code < 500
}

// execInPod runs cmd in a container, as the request's user, and collects up
// to limit bytes of stdout. Output beyond the limit is dropped without error. It returns what
// the command wrote to stderr.
func (h *Handler) execInPod(r *http.Request, t podFileTarget, cmd []string, stdout *bytes.Buffer, limit int) (string, error) {
	ctx, cancel := context.WithTimeout(r.Context(), podExecTimeout)
	defer cancel()

	executor, err := h.podExecutor(r, t.namespace, t.pod, &corev1.PodExecOptions{Container: t.container, Command: cmd, Stdout: true, Stderr: true})
	if err != nil {
		return "", err
	}
	stderr := &limitedBuffer{max: 16 << 10}
	outW, errW := &syncWriter{w: &cappedWriter{buf: stdout, max: limit}}, &syncWriter{w: stderr}
	err = executor.StreamWithContext(ctx, remotecommand.StreamOptions{Stdout: outW, Stderr: errW})
	outW.close()
	errW.close()
	if errors.Is(err, errOutputLimit) || (err != nil && strings.Contains(err.Error(), errOutputLimit.Error())) {
		err = nil
	}
	return stderr.String(), err
}

// otherProcessRoot matches the paths under which a debug container sees
// another container's files: /proc/1/root of the process it shares.
var otherProcessRoot = regexp.MustCompile(`^/proc/[0-9]+/root(/|$)`)

// writePodExecError turns common exec failures at path into messages a user can act on.
func writePodExecError(w http.ResponseWriter, r *http.Request, err error, stderr, path string) {
	msg := strings.TrimSpace(stderr)
	combined := err.Error() + " " + msg
	switch {
	case noShell(err, msg):
		writeError(w, r, http.StatusUnprocessableEntity, ErrCodeBadRequest,
			"This container has no shell or core utilities (for example a distroless image), so its files cannot be browsed.")
	case execForbidden(err):
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"You may not run commands in this pod, which the Files view needs (create on pods/exec).")
	case execRefused(err):
		formatResourceError(w, r, err, "pods", r.PathValue("pod"))
	case strings.Contains(msg, "Permission denied") && otherProcessRoot.MatchString(path):
		// The kernel's ptrace check on /proc/N/root (handleDebugPod).
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"This debug container can't read the files of the container it debugs. It would need to run as root with SYS_PTRACE, "+
				"which the namespace's Pod Security level or a policy can refuse, or as that container's user and group.")
	case strings.Contains(msg, "Permission denied"):
		// Before "can't cd", which BusyBox also says for this.
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden, "The container user cannot read that path.")
	case strings.Contains(msg, "No such file") || strings.Contains(msg, "can't cd") || strings.Contains(msg, "can't open"):
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound, "That path does not exist in the container.")
	default:
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeInternalError, "Could not run a command in the container", strings.TrimSpace(combined))
	}
}

// parseFileListing parses listScript output for the directory dir: the
// first maxListedFiles entries, and how many the directory holds (the
// script's count, or the stat lines when it gave none).
func parseFileListing(out, dir string) (entries []PodFileEntry, total int) {
	entries = make([]PodFileEntry, 0)
	targets := map[string]string{}
	lines := 0
	var link string
	for line := range strings.SplitSeq(out, "\n") {
		if link != "" {
			targets[link], link = line, ""
			continue
		}
		if name, ok := strings.CutPrefix(line, "->"); ok {
			link = strings.TrimPrefix(name, "./")
			continue
		}
		if n, ok := strings.CutPrefix(line, "total|"); ok {
			total, _ = strconv.Atoi(n)
			continue
		}
		fields := strings.SplitN(line, "|", 7)
		if len(fields) != 7 {
			continue
		}
		lines++
		if len(entries) >= maxListedFiles {
			continue
		}
		size, _ := strconv.ParseInt(fields[1], 10, 64)
		mtime, _ := strconv.ParseInt(fields[5], 10, 64)
		name := strings.TrimPrefix(fields[6], "./")
		entries = append(entries, PodFileEntry{
			Name:        name,
			Path:        path.Join(dir, name),
			Type:        fileType(fields[0]),
			Size:        size,
			Permissions: fields[2],
			Owner:       fields[3],
			Group:       fields[4],
			ModifiedAt:  time.Unix(mtime, 0).UTC(),
		})
	}
	for i := range entries {
		if entries[i].Type == "symlink" {
			entries[i].Target = targets[entries[i].Name]
		}
	}
	return entries, max(total, lines)
}

func fileType(statType string) string {
	switch statType {
	case "directory":
		return "directory"
	case "symbolic link":
		return "symlink"
	default:
		return "file"
	}
}
