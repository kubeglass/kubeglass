// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"runtime"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/extensions"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// Why GET /api/v1/extensions/file says the file can't be saved.
const (
	// The user isn't a KubeGlass admin.
	extensionsSaveAdmin = "admin"
	// KubeGlass runs with --read-only.
	extensionsSaveReadOnly = "readOnly"
	// The file can't be written where it is (a ConfigMap mount); the detail says why.
	extensionsSaveNotWritable = "notWritable"
)

// ErrCodeInvalidExtensions is a save of an extensions file with mistakes.
const ErrCodeInvalidExtensions = "invalid_extensions"

// ExtensionsHandler serves the extensions file (internal/extensions): what
// it adds, its text for Settings › Extensions, checking and saving it, and
// importing k9s's plugins, hotkeys and aliases.
type ExtensionsHandler struct {
	store   *extensions.Store
	isAdmin func(user string, groups []string) bool
	// local is true outside a cluster, where the person using KubeGlass
	// runs it and may import their own k9s files.
	local    bool
	readOnly bool
	// k9sDirs are the folders to look for k9s's files in.
	k9sDirs func() []string
	logger  zerolog.Logger
}

// NewExtensionsHandler serves store. Saving needs isAdmin (nil lets everyone)
// and a server that isn't read-only; importing from k9s needs local too.
func NewExtensionsHandler(store *extensions.Store, isAdmin func(string, []string) bool, local, readOnly bool) *ExtensionsHandler {
	if isAdmin == nil {
		isAdmin = func(string, []string) bool { return true }
	}
	return &ExtensionsHandler{
		store:    store,
		isAdmin:  isAdmin,
		local:    local,
		readOnly: readOnly,
		k9sDirs: func() []string {
			home, _ := os.UserHomeDir()
			return extensions.K9sDirs(os.Getenv, home, runtime.GOOS)
		},
		logger: log.With().Str("component", "extensions-api").Logger(),
	}
}

// RegisterRoutes mounts the extensions endpoints. PUT .../file and GET
// .../k9s are admin-only (middleware.RequireAdmin).
func (h *ExtensionsHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/extensions", h.handleGet)
	r.HandleFunc("GET /api/v1/extensions/file", h.handleGetFile)
	r.HandleFunc("PUT /api/v1/extensions/file", h.handleSave)
	r.HandleFunc("POST /api/v1/extensions/validate", h.handleValidate)
	r.HandleFunc("GET /api/v1/extensions/k9s", h.handleK9s)
}

// GET /api/v1/extensions: what the file adds, where it is, and its mistakes.
func (h *ExtensionsHandler) handleGet(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, Response{Data: h.store.Get()})
}

// extensionsFile is GET /api/v1/extensions/file.
type extensionsFile struct {
	extensions.Text
	// CanSave is whether this user can save the file here; SaveBlocked
	// says why not (extensionsSave*).
	CanSave     bool   `json:"canSave"`
	SaveBlocked string `json:"saveBlocked,omitempty"`
	// CanImport is whether k9s's files can be imported: KubeGlass runs on
	// this computer and the file can be saved.
	CanImport bool `json:"canImport"`
	// InCluster is true where a saved file lasts only as long as its
	// volume, and the chart's extensions value is the lasting place.
	InCluster bool `json:"inCluster"`
}

// GET /api/v1/extensions/file: the file's text, for the editor.
func (h *ExtensionsHandler) handleGetFile(w http.ResponseWriter, r *http.Request) {
	text, err := h.store.Text()
	if err != nil {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeReadError, "Couldn't read the extensions file", err.Error())
		return
	}
	out := extensionsFile{Text: text, InCluster: !h.local}
	switch {
	case !h.isAdmin(getUserFromContext(r)):
		out.SaveBlocked = extensionsSaveAdmin
		// Only admins learn why the server can't write.
		out.NotWritable = ""
	case h.readOnly:
		out.SaveBlocked = extensionsSaveReadOnly
	case text.NotWritable != "":
		out.SaveBlocked = extensionsSaveNotWritable
	default:
		out.CanSave = true
	}
	out.CanImport = out.CanSave && h.local
	writeJSON(w, http.StatusOK, Response{Data: out})
}

// extensionsText is the body of POST .../validate and PUT .../file.
type extensionsText struct {
	Content string `json:"content"`
	// BaseHash is the version the edit started from ("" for no file).
	BaseHash string `json:"baseHash"`
	// Force saves over a version changed since.
	Force bool `json:"force"`
}

// extensionsBodyLimit leaves room for JSON's escaping of a file of MaxSize.
const extensionsBodyLimit = 3 * extensions.MaxSize

func (h *ExtensionsHandler) readText(w http.ResponseWriter, r *http.Request) (extensionsText, bool) {
	var body extensionsText
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, extensionsBodyLimit)).Decode(&body); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidJSON, "The body must be JSON with the file as content")
		return body, false
	}
	if len(body.Content) > extensions.MaxSize {
		writeError(w, r, http.StatusRequestEntityTooLarge, ErrCodeBodyTooLarge, extensions.ErrTooLarge.Error())
		return body, false
	}
	return body, true
}

// validated is POST /api/v1/extensions/validate: what the content would
// add, and its mistakes.
type validated struct {
	Problems []extensions.Problem `json:"problems"`
	File     extensions.File      `json:"file"`
}

// POST /api/v1/extensions/validate: checks content without saving it, for
// the editor's marks and preview.
func (h *ExtensionsHandler) handleValidate(w http.ResponseWriter, r *http.Request) {
	body, ok := h.readText(w, r)
	if !ok {
		return
	}
	f, problems := extensions.Parse([]byte(body.Content))
	if problems == nil {
		problems = []extensions.Problem{}
	}
	writeJSON(w, http.StatusOK, Response{Data: validated{Problems: problems, File: f}})
}

// invalidExtensions is the 422 answer to a save with mistakes.
type invalidExtensions struct {
	Error    string               `json:"error"`
	Message  string               `json:"message"`
	Problems []extensions.Problem `json:"problems"`
}

// PUT /api/v1/extensions/file: saves the file, keeping the version it
// replaces as a backup, and serves what it adds now.
func (h *ExtensionsHandler) handleSave(w http.ResponseWriter, r *http.Request) {
	if h.readOnly {
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden, "KubeGlass is read-only.")
		return
	}
	body, ok := h.readText(w, r)
	if !ok {
		return
	}
	saved, err := h.store.Save([]byte(body.Content), body.BaseHash, body.Force)
	if invalid, ok := errors.AsType[*extensions.InvalidError](err); ok {
		writeJSON(w, http.StatusUnprocessableEntity, invalidExtensions{
			Error:    ErrCodeInvalidExtensions,
			Message:  "The extensions file has mistakes; fix them before saving.",
			Problems: invalid.Problems,
		})
		return
	}
	switch {
	case errors.Is(err, extensions.ErrChanged):
		writeError(w, r, http.StatusConflict, ErrCodeConflict, "The extensions file changed since you opened it.")
		return
	case errors.Is(err, extensions.ErrNotWritable):
		writeDetailedError(w, r, http.StatusConflict, ErrCodeForbidden, "KubeGlass can't write the extensions file where it is.", err.Error())
		return
	case err != nil:
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError, "Couldn't save the extensions file", err.Error())
		return
	}
	user, groups := getUserFromContext(r)
	h.logger.Info().
		Str("audit", "extensions").
		Str("user", user).
		Strs("groups", groups).
		Str("path", h.store.Path()).
		Str("backup", saved.Backup).
		Str("request_id", middleware.GetRequestID(r.Context())).
		Msg("Extensions file saved")
	writeJSON(w, http.StatusOK, Response{Data: saved})
}

// k9sPreview is GET /api/v1/extensions/k9s: what importing k9s's files
// would add, and the extensions file with it, to save as it is.
type k9sPreview struct {
	extensions.K9sImport
	// Content is the extensions file with the imported entries added;
	// BaseHash is the version it was made from.
	Content  string `json:"content"`
	BaseHash string `json:"baseHash"`
}

// GET /api/v1/extensions/k9s: reads k9s's plugins.yaml, hotkeys.yaml and
// aliases.yaml from this computer and shows what maps. Only outside a
// cluster, where they are the user's own files.
func (h *ExtensionsHandler) handleK9s(w http.ResponseWriter, r *http.Request) {
	if !h.local {
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden, "Importing from k9s works when KubeGlass runs on your computer, not in a cluster.")
		return
	}
	dirs := h.k9sDirs()
	dir := extensions.FindK9s(dirs)
	if dir == "" {
		writeJSON(w, http.StatusOK, Response{Data: k9sPreview{K9sImport: extensions.K9sImport{Looked: dirs, Files: []extensions.K9sFile{}, Entries: []extensions.K9sEntry{}}}})
		return
	}
	text, err := h.store.Text()
	if err != nil {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeReadError, "Couldn't read the extensions file", err.Error())
		return
	}
	current, _ := extensions.Parse([]byte(text.Content))
	imp := extensions.ImportK9s(dir, current)
	imp.Looked = dirs
	content, err := extensions.Merge([]byte(text.Content), imp.Add)
	if err != nil {
		writeDetailedError(w, r, http.StatusUnprocessableEntity, ErrCodeInvalidExtensions, "Fix the extensions file's YAML before importing into it", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: k9sPreview{K9sImport: imp, Content: string(content), BaseHash: text.Hash}})
}
