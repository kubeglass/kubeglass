// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bytes"
	"net/http"
	"strings"

	"github.com/kubeglass/kubeglass/internal/audit"
)

// PodFileMkdirPattern is the route that makes a directory in a container.
const PodFileMkdirPattern = "POST /api/v1/namespaces/{namespace}/pods/{pod}/files/mkdir"

// PodDirectory is the answer to making a directory.
type PodDirectory struct {
	Path string `json:"path"`
}

// handleMakePodDirectory makes a directory in a container, with the
// directories above it that are missing, as mkdir -p does. A folder
// upload makes its folders with it before it uploads their files, which
// go one by one into directories that exist.
//
//	POST /api/v1/namespaces/{namespace}/pods/{pod}/files/mkdir?container=<c>&path=<directory>
//
// It answers 201 with the path, also when the directory was there. The
// command runs as the user, so it needs create on pods/exec.
func (h *Handler) handleMakePodDirectory(w http.ResponseWriter, r *http.Request) {
	target, ok := h.podFileTarget(w, r)
	if !ok {
		return
	}
	audit.Note(r.Context(), "container", target.container)
	audit.Note(r.Context(), "directory", target.path)
	var out bytes.Buffer
	// mkdir itself, without a shell: the path is an argument, never parsed.
	stderr, err := h.execInPod(r, target, []string{"mkdir", "-p", "--", target.path}, &out, 1<<10)
	if err != nil {
		writeMkdirError(w, r, err, stderr, target.path)
		return
	}
	writeJSON(w, http.StatusCreated, Response{Data: PodDirectory{Path: target.path}})
}

// writeMkdirError turns a failed mkdir into a message a user can act on.
func writeMkdirError(w http.ResponseWriter, r *http.Request, err error, stderr, dir string) {
	msg := strings.TrimSpace(stderr)
	switch {
	case noShell(err, msg):
		writeError(w, r, http.StatusUnprocessableEntity, ErrCodeBadRequest,
			"This container has no mkdir (for example a distroless image), so folders can't be made in it.")
	case execForbidden(err):
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"You may not run commands in this pod, which making a folder needs (create on pods/exec).")
	case strings.Contains(msg, "Not a directory"), strings.Contains(msg, "File exists"):
		writeError(w, r, http.StatusConflict, ErrCodeConflict, "A file is in the way of the folder "+dir+".")
	case strings.Contains(msg, "Read-only file system"):
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden, dir+" is on a read-only filesystem.")
	case strings.Contains(msg, "Permission denied"):
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden, "The container user may not make the folder "+dir+".")
	case strings.Contains(msg, "No space left"), strings.Contains(msg, "Disk quota exceeded"):
		writeError(w, r, http.StatusInsufficientStorage, ErrCodeBadRequest, "The container's filesystem has no room for the folder.")
	default:
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeInternalError, "Could not make the folder in the container", strings.TrimSpace(err.Error()+" "+msg))
	}
}
