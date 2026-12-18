// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/rs/zerolog"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/kubeglass/kubeglass/internal/changes"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/store"
)

const (
	defaultChangesLimit = 200
	maxChangesLimit     = 1000
)

// ChangesHandler serves what the change recorders saw in the request's
// cluster (see internal/changes).
type ChangesHandler struct {
	km  *k8s.KubeManager
	mgr *changes.Manager
}

// NewChangesHandler returns a handler reading from mgr.
func NewChangesHandler(km *k8s.KubeManager, mgr *changes.Manager) *ChangesHandler {
	return &ChangesHandler{km: km, mgr: mgr}
}

// RegisterRoutes adds GET /api/v1/changes and the route that undoes one.
func (h *ChangesHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/changes", h.handleList)
	r.HandleFunc("POST /api/v1/namespaces/{namespace}/{resource}/{name}/revert", h.handleRevert)
}

// ChangesResponse is what GET /api/v1/changes returns.
type ChangesResponse struct {
	// Changes are the newest first.
	Changes []changes.Change `json:"changes"`
	// Total is how many matched, of which Changes is the newest.
	Total int `json:"total"`
	// Since is when the record of the changes people and tools made
	// starts being complete. KubeGlass records only while it runs, so it
	// can have gaps after that.
	Since time.Time `json:"since"`
	// AutomaticSince is when the record of automatic changes starts being
	// complete, when that is later than Since: KubeGlass keeps fewer of
	// them. It is absent otherwise.
	AutomaticSince time.Time `json:"automaticSince,omitzero"`
	// Unrecorded are the kinds asked for (every recorded kind, or the
	// resource asked for) that KubeGlass records no changes to: in the
	// namespace asked for, or, without one, in any namespace. Its
	// credentials for the cluster may not list them there, or, where
	// PartlyRecorded says the namespace is left out, it records as many
	// namespaces one at a time as it does.
	Unrecorded []string `json:"unrecorded,omitempty"`
	// PartlyRecorded are the kinds asked for that KubeGlass records in
	// some namespaces only: its credentials for the cluster may list them
	// there and not across the cluster. Each names the namespaces it
	// records them in, and those it may list them in too that it leaves
	// out (the first of them, LeftOutCount saying how many), that the user
	// may list them in: with a namespace asked for, only that one
	// (changes.PartlyIn).
	PartlyRecorded []changes.Partly `json:"partlyRecorded,omitempty"`
	// History says whether the cluster's own records (rollouts, Helm
	// releases, config writes) were read yet, which couldn't be (in the
	// namespace asked for, or anywhere) and which were read in some
	// namespaces only; absent when nothing reads them.
	History *changes.HistoryState `json:"history,omitempty"`
}

// historyOf is whether cluster's own records were read into its log, and
// which of them couldn't be in namespace ("" for the whole cluster), for
// the user in ctx, or nil when nothing reads them.
func historyOf(ctx context.Context, log *changes.Log, namespace string) *changes.HistoryState {
	if log == nil {
		return nil
	}
	if h := log.History(); h.State != "" {
		h = h.In(namespace)
		h.PartlyRead = visiblePartly(ctx, h.PartlyRead)
		return &h
	}
	return nil
}

// handleList lists recorded changes the user may see.
//
// GET /api/v1/changes?namespace=&resource=deployments&name=&after=RFC3339&automatic=true&limit=200
func (h *ChangesHandler) handleList(w http.ResponseWriter, r *http.Request) {
	cluster := h.cluster(r)
	q := r.URL.Query()
	f := changes.Filter{
		Namespace: q.Get("namespace"),
		Resource:  q.Get("resource"),
		Name:      q.Get("name"),
		Automatic: q.Get("automatic") == "true",
	}
	if a := q.Get("after"); a != "" {
		t, err := time.Parse(time.RFC3339, a)
		if err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, "after must be an RFC 3339 time")
			return
		}
		f.After = t
	}
	limit := defaultChangesLimit
	if l := q.Get("limit"); l != "" {
		n, err := strconv.Atoi(l)
		if err != nil || n < 1 {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, "limit must be a positive number")
			return
		}
		limit = min(n, maxChangesLimit)
	}

	log := h.mgr.Use(cluster)
	if log == nil {
		writeJSON(w, http.StatusOK, Response{Data: ChangesResponse{Changes: []changes.Change{}}})
		return
	}
	// The recorder watches as KubeGlass, so each change is shown only to
	// someone who may list that kind in that namespace.
	ctx := r.Context()
	f.Allow = func(c changes.Change) bool { return mayListChange(ctx, c) }
	list, total := log.Query(f, limit)
	if list == nil {
		list = []changes.Change{}
	}
	// Requests that ran long, such as a Helm upgrade, are audited after
	// the recorder first asked.
	h.mgr.Attribute(cluster, list)
	partly := log.PartlyRecorded()
	writeJSON(w, http.StatusOK, Response{Data: ChangesResponse{
		Changes: list, Total: total, Since: h.mgr.Since(cluster), AutomaticSince: h.mgr.AutomaticSince(cluster),
		Unrecorded:     unrecorded(changes.MissingIn(log.Unrecorded(), partly, f.Namespace), f.Resource),
		PartlyRecorded: visiblePartly(ctx, changes.PartlyIn(partlyRecorded(partly, f.Resource), f.Namespace)),
		History:        historyOf(ctx, log, f.Namespace),
	}})
}

// mayListChange reports whether the user in ctx may see c: list its kind
// in its namespace, or Secrets there for a Helm release, whose history
// Helm keeps in Secrets.
func mayListChange(ctx context.Context, c changes.Change) bool {
	group, resource := changes.Access(c)
	return canI(ctx, "list", group, resource, c.Namespace)
}

// unrecorded is the kinds of all that a list of resource ("" for every
// kind) is about, or nil.
func unrecorded(all []string, resource string) []string {
	if resource == "" || len(all) == 0 {
		return all
	}
	if slices.Contains(all, resource) {
		return []string{resource}
	}
	return nil
}

// visiblePartly is partly naming only the namespaces the user in ctx may
// list each kind in: KubeGlass finds them as itself, and the user may not
// know of the others.
func visiblePartly(ctx context.Context, partly []changes.Partly) []changes.Partly {
	for i := range partly {
		p := &partly[i]
		group, resource := changes.ResourceAccess(p.Resource)
		hidden := func(ns string) bool { return !canI(ctx, "list", group, resource, ns) }
		p.Namespaces = slices.DeleteFunc(p.Namespaces, hidden)
		p.LeftOut = slices.DeleteFunc(p.LeftOut, hidden)
	}
	return partly
}

// partlyRecorded is the kinds of all that a list of resource ("" for
// every kind) is about.
func partlyRecorded(all []changes.Partly, resource string) []changes.Partly {
	if resource == "" {
		return all
	}
	return slices.DeleteFunc(all, func(p changes.Partly) bool { return p.Resource != resource })
}

func (h *ChangesHandler) cluster(r *http.Request) string {
	if c := k8s.ClientsFrom(r.Context()); c != nil && c.Context != "" {
		return c.Context
	}
	if h.km != nil {
		return h.km.CurrentContext()
	}
	return ""
}

// RevertResponse is what POST …/revert returns.
type RevertResponse struct {
	// Before is the object as it is now; null for an object the change
	// deleted.
	Before map[string]any `json:"before"`
	// After is the object once the change is undone, or as it would be
	// with dryRun.
	After  map[string]any `json:"after"`
	DryRun bool           `json:"dryRun"`
}

// changedSinceResponse is the 409 for a change whose fields changed again.
type changedSinceResponse struct {
	Error   string   `json:"error"`
	Message string   `json:"message"`
	Paths   []string `json:"paths"`
}

var noRevertMessages = map[string]string{
	changes.NoRevertSecret:     "KubeGlass keeps only hashes of Secret values, so it can't put the old ones back.",
	changes.NoRevertLarge:      "The change was too large to keep a copy of.",
	changes.NoRevertExpired:    "KubeGlass no longer keeps what it would take to undo this change.",
	changes.NoRevertUnknown:    "The cluster's records say when this was written, not what it held before.",
	changes.NoRevertSuperseded: "A later revision changed the pod template again; going back to the one before would undo that too.",
	changes.NoRevertHelm:       "Roll the release back with Helm, from its history.",
	changes.NoRevertDeleted:    "The object was deleted after this change.",
	changes.NoRevertFolded:     "One of the updates it stands for removed a field that holds other fields, such as a ConfigMap's data, and a later one set it again; KubeGlass can't undo those together.",
}

// handleRevert undoes a recorded change as the signed-in user: it puts
// back the fields an update changed, or creates a deleted object again.
// It refuses when those fields have changed again since, so it never
// undoes a later change as well. With dryRun=true the API server checks
// the result without saving it.
//
// POST /api/v1/namespaces/{namespace}/{resource}/{name}/revert?change=<id>[&group=<g>][&dryRun=true]
func (h *ChangesHandler) handleRevert(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	namespace, resource, name := r.PathValue("namespace"), r.PathValue("resource"), r.PathValue("name")
	id, err := strconv.ParseUint(q.Get("change"), 10, 64)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, "change must be the ID of a recorded change")
		return
	}
	log := h.mgr.Use(h.cluster(r))
	var c changes.Change
	found := false
	if log != nil {
		c, found = log.Get(id)
	}
	if !found || c.Namespace != namespace || c.Resource != resource || c.Name != name || c.Group != q.Get("group") {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound, "KubeGlass has no record of that change to this object")
		return
	}
	if c.Reverted {
		writeError(w, r, http.StatusConflict, "already_reverted", "This change was already undone.")
		return
	}
	if !c.Revertible {
		msg, ok := noRevertMessages[c.NoRevert]
		if !ok {
			msg = "KubeGlass can't undo this kind of change."
		}
		writeError(w, r, http.StatusUnprocessableEntity, "not_revertible", msg)
		return
	}

	dryRun := q.Get("dryRun") == "true"
	before, after, err := changes.Revert(r.Context(), h.km.Request(r.Context()).Dynamic, c, dryRun)
	var since *changes.ChangedSinceError
	switch {
	case errors.As(err, &since):
		writeJSON(w, http.StatusConflict, changedSinceResponse{
			Error:   "changed_since",
			Message: "These fields have changed again since, so undoing this change would undo the later one too.",
			Paths:   since.Paths,
		})
		return
	case errors.Is(err, changes.ErrReplaced):
		writeError(w, r, http.StatusConflict, "replaced", "The object was deleted and created again since this change, so undoing it would change another object.")
		return
	case errors.Is(err, changes.ErrNoUndo):
		writeError(w, r, http.StatusUnprocessableEntity, "not_revertible", "KubeGlass can't undo this kind of change.")
		return
	case err != nil:
		formatResourceError(w, r, err, resource, name)
		return
	}
	if !dryRun {
		log.MarkReverted(id)
	}
	out := RevertResponse{DryRun: dryRun}
	for _, o := range []struct {
		obj  *unstructured.Unstructured
		into *map[string]any
	}{{before, &out.Before}, {after, &out.After}} {
		if o.obj == nil {
			continue
		}
		o.obj.SetManagedFields(nil)
		if isSecretResource(c.Group, c.Resource) {
			redactUnstructuredSecret(o.obj.Object)
		}
		*o.into = o.obj.Object
	}
	writeJSON(w, http.StatusOK, Response{Data: out})
}

// changeStore keeps recorded changes in the data store.
type changeStore struct {
	s      *store.Store
	logger zerolog.Logger
}

// NewChangeStore returns a changes.Persister backed by s, or nil without one.
func NewChangeStore(s *store.Store, logger zerolog.Logger) changes.Persister {
	if s == nil {
		return nil
	}
	return &changeStore{s: s, logger: logger}
}

// storedChange is a change as the store keeps it: with its undo, which
// the API leaves out.
type storedChange struct {
	changes.Change
	Undo *changes.Undo `json:"undo,omitempty"`
}

// record is c as the store keeps it.
func record(c changes.Change) (store.ChangeRecord, error) {
	b, err := json.Marshal(storedChange{Change: c, Undo: c.Undo})
	return store.ChangeRecord{At: c.Time, ID: strconv.FormatUint(c.ID, 10), Data: b, Automatic: c.Automatic}, err
}

func (p *changeStore) Save(cluster string, c changes.Change) {
	r, err := record(c)
	if err == nil {
		err = p.s.SaveChange(cluster, r)
	}
	if err != nil {
		p.logger.Debug().Err(err).Msg("Change not saved")
	}
}

func (p *changeStore) SaveAll(cluster string, list []changes.Change) {
	records := make([]store.ChangeRecord, 0, len(list))
	for _, c := range list {
		if r, err := record(c); err == nil {
			records = append(records, r)
		}
	}
	if err := p.s.SaveChanges(cluster, records); err != nil {
		p.logger.Debug().Err(err).Msg("Changes not saved")
	}
}

func (p *changeStore) Load(cluster string, people, automatic int) ([]changes.Change, changes.Dropped) {
	var dropped changes.Dropped
	var out []changes.Change
	for _, kind := range []struct {
		automatic bool
		limit     int
		left      *time.Time
	}{{false, people, &dropped.People}, {true, automatic, &dropped.Automatic}} {
		raw, left, err := p.s.RecentChanges(cluster, kind.automatic, kind.limit)
		if err != nil {
			p.logger.Warn().Err(err).Msg("Couldn't load saved changes")
		}
		*kind.left = left
		for _, b := range raw {
			var c storedChange
			if json.Unmarshal(b, &c) == nil {
				c.Change.Undo = c.Undo
				out = append(out, c.Change)
			}
		}
	}
	// Oldest first, as the log takes them; IDs keep the order of those at the same time.
	slices.SortStableFunc(out, func(a, b changes.Change) int { return cmp.Or(a.Time.Compare(b.Time), cmp.Compare(a.ID, b.ID)) })
	return out, dropped
}

func (p *changeStore) Started(cluster string, now time.Time) time.Time {
	t, err := p.s.ChangeLogStarted(cluster, now)
	if err != nil {
		return now
	}
	return t
}

func (p *changeStore) Retention() time.Duration { return p.s.Retention() }
