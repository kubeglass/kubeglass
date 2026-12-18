// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/rs/zerolog"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/tools/cache"
)

// What the cluster keeps of its own past, read when a recorder starts so
// that the history doesn't begin then:
//
//   - a Deployment's ReplicaSets, one per revision of its pod template,
//     made when the revision rolled out;
//   - a StatefulSet's or DaemonSet's ControllerRevisions, the same;
//   - Helm's release records, one per revision of a release (helm.go);
//   - for the ConfigMaps and Secrets pods read, when each was created and
//     last written, and by which field manager, though not what it held.
//
// These changes carry a Source. Within a log they are told apart from the
// same changes seen by the recorder, or read on an earlier start (twins).

var (
	gvrDeployments         = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	gvrStatefulSets        = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "statefulsets"}
	gvrDaemonSets          = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "daemonsets"}
	gvrCronJobs            = schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "cronjobs"}
	gvrReplicaSets         = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}
	gvrControllerRevisions = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "controllerrevisions"}
	gvrConfigMaps          = schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}
	gvrSecrets             = schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
)

// Tunables, variables so tests can change them.
var (
	// maxSeeded bounds the changes read from one cluster's records, the
	// newest kept, so a big cluster's past can't crowd out what the
	// recorder sees (a log holds logCapacity).
	maxSeeded = 1000
	// historyPage is how many objects one list call asks for.
	historyPage int64 = 250
)

// attributionWindow is how close a field manager's write must be to a
// revision for the manager to be taken as the one that made it. Entries
// keep one-second times, and the controller makes the ReplicaSet or
// ControllerRevision a moment after the template changed.
const attributionWindow = 5 * time.Second

// revisionAnnotation and revisionHistoryAnnotation say which revisions of
// its Deployment a ReplicaSet stood for: the current one, and those before
// a rollback brought it back.
const (
	revisionAnnotation        = "deployment.kubernetes.io/revision"
	revisionHistoryAnnotation = "deployment.kubernetes.io/revision-history"
	changeCauseAnnotation     = "kubernetes.io/change-cause"
)

// history reads one cluster's records, back to since.
type history struct {
	client dynamic.Interface
	helm   *HelmClients
	since  time.Time
	logger zerolog.Logger
	// stores hold the kinds the recorder watches, synced, by where they
	// are watched: they are read from there rather than listed again.
	stores map[storeKey]cache.Store
	// scope says where each kind is read; nil reads all in the whole
	// cluster.
	scope *scope
	// only, when set, limits the read to that namespace: one the
	// recorder has just begun to record.
	only string
	// notes say how reading each kind of record went, by key ("replicasets",
	// "helmreleases") and place ("" for the whole cluster, else a
	// namespace): nil where it was read.
	notes map[string]map[string]error
	// unread are the records read couldn't read, by key, and partly those
	// it read in some namespaces only (coverage).
	unread []string
	partly []Partly
}

// storeKey says which of the recorder's stores holds a kind: the one for
// the whole cluster (namespace ""), or a namespace's.
type storeKey struct {
	gvr       schema.GroupVersionResource
	namespace string
}

// errNotListed notes a kind the identity may list in no namespace the
// history reads.
var errNotListed = errors.New("may not be listed in any namespace read")

// note records how reading key in place went. A failure stays noted.
func (h *history) note(key, place string, err error) {
	if h.notes == nil {
		h.notes = map[string]map[string]error{}
	}
	if h.notes[key] == nil {
		h.notes[key] = map[string]error{}
	}
	if prev, ok := h.notes[key][place]; !ok || prev == nil {
		h.notes[key][place] = err
	}
}

// places are where the history reads key: the whole cluster (""), or
// each namespace the scope lists it in, or only h.only. A kind listed
// nowhere is noted unread.
func (h *history) places(key string) []string {
	if h.only != "" {
		limited := h.scope != nil && h.scope.limited[key]
		switch {
		case limited && slices.Contains(h.scope.in[key], h.only):
			return []string{h.only}
		case limited, key == HelmResource:
			// Helm's records need no workloads to be read with, so where
			// they are read in the whole cluster, they have been.
			return nil
		}
		return []string{h.only}
	}
	places := h.scope.places(key)
	if len(places) == 0 {
		h.note(key, "", errNotListed)
	}
	return places
}

// placeOf is where a record in namespace is noted: the namespace when key
// is read one namespace at a time, else the whole cluster.
func (h *history) placeOf(key, namespace string) string {
	if h.only != "" || (h.scope != nil && h.scope.limited[key]) {
		return namespace
	}
	return ""
}

// coverage works out unread and partly from the notes.
func (h *history) coverage() {
	h.unread, h.partly = nil, nil
	for key, byPlace := range h.notes {
		if err, ok := byPlace[""]; ok {
			if err != nil {
				h.unread = append(h.unread, key)
			}
			continue
		}
		var read []string
		for ns, err := range byPlace {
			if err == nil {
				read = append(read, ns)
			}
		}
		if len(read) == 0 {
			h.unread = append(h.unread, key)
			continue
		}
		slices.Sort(read)
		h.partly = append(h.partly, Partly{Resource: key, Namespaces: read})
	}
	slices.Sort(h.unread)
	slices.SortFunc(h.partly, func(a, b Partly) int { return strings.Compare(a.Resource, b.Resource) })
}

// listTimeout bounds one list call, so a cluster that stops answering
// doesn't hold up the rest.
const listTimeout = 30 * time.Second

// pending is a change the records tell of, before it is worked out: when
// it was, and how to make it. read works out only the newest maxSeeded,
// since a diff or a Helm record can be costly.
type pending struct {
	at    time.Time
	build func() []Change
}

// workload is a Deployment, StatefulSet or DaemonSet, as the history needs it.
type workload struct {
	kind, resource       string
	uid, namespace, name string
	created              time.Time
	writes               []write
	// creator is the field manager that made it, or "" when that can't be
	// told (creator).
	creator string
}

// revision is one revision of a workload's pod template.
type revision struct {
	number   int64
	template map[string]any
	// made is when the object behind it was made, and first whether that
	// was for this revision: a ReplicaSet or ControllerRevision brought
	// back by a rollback stands for a later revision too.
	made  time.Time
	first bool
	cause string
	// lastWrite is when a controller last wrote the ReplicaSet, which it
	// does when it scales it down at the end of the next rollout.
	lastWrite time.Time
}

// read returns what the cluster's records say changed after since, the
// newest maxSeeded of them. h.unread and h.partly say what it couldn't read.
func (h *history) read(ctx context.Context) []Change {
	h.notes = nil
	workloads := map[string]*workload{}
	refs := map[ConfigRef]map[string]bool{} // by namespace
	for _, k := range []struct {
		gvr  schema.GroupVersionResource
		kind string
	}{{gvrDeployments, "Deployment"}, {gvrStatefulSets, "StatefulSet"}, {gvrDaemonSets, "DaemonSet"}, {gvrCronJobs, "CronJob"}} {
		h.objects(ctx, k.gvr, metav1.ListOptions{}, func(u *unstructured.Unstructured) {
			path := []string{"spec", "template", "spec"}
			if k.kind == "CronJob" {
				path = []string{"spec", "jobTemplate", "spec", "template", "spec"}
			} else {
				workloads[string(u.GetUID())] = newWorkload(k.kind, k.gvr.Resource, u)
			}
			if spec, ok := podSpec(u, path...); ok {
				for _, r := range PodConfig(spec) {
					if refs[r] == nil {
						refs[r] = map[string]bool{}
					}
					refs[r][u.GetNamespace()] = true
				}
			}
		})
	}

	var todo []pending
	for _, w := range workloads {
		if w.created.After(h.since) {
			c := Change{
				Time: w.created, Action: "created", Group: "apps", Resource: w.resource, Kind: w.kind,
				Namespace: w.namespace, Name: w.name, UID: w.uid, Manager: w.creator, Source: SourceMetadata,
			}
			todo = append(todo, pending{at: c.Time, build: func() []Change { return []Change{c} }})
		}
	}
	rs, _ := h.replicaSets(ctx, workloads)
	for uid, revs := range rs {
		todo = append(todo, h.revisionChanges(workloads[uid], revs, SourceReplicaSets)...)
	}
	cr, _ := h.controllerRevisions(ctx, workloads)
	for uid, revs := range cr {
		todo = append(todo, h.revisionChanges(workloads[uid], revs, SourceControllerRevisions)...)
	}
	todo = append(todo, h.config(ctx, refs)...)
	todo = append(todo, h.helmReleases(ctx)...)

	// Only the newest are worked out.
	slices.SortStableFunc(todo, func(a, b pending) int { return b.at.Compare(a.at) })
	if len(todo) > maxSeeded {
		todo = todo[:maxSeeded]
	}
	var out []Change
	for _, p := range todo {
		if ctx.Err() != nil {
			for _, place := range h.places(HelmResource) {
				h.note(HelmResource, place, ctx.Err())
			}
			break
		}
		out = append(out, p.build()...)
	}
	h.coverage()
	slices.SortStableFunc(out, func(a, b Change) int { return b.Time.Compare(a.Time) })
	return out
}

// objects calls fn with every object of gvr in each place the history
// reads it, noting how that went: from the recorder's synced store when it
// has one, else listed (eachIn).
func (h *history) objects(ctx context.Context, gvr schema.GroupVersionResource, opts metav1.ListOptions, fn func(*unstructured.Unstructured)) {
	for _, place := range h.places(gvr.Resource) {
		h.note(gvr.Resource, place, h.objectsIn(ctx, gvr, place, opts, fn))
	}
}

func (h *history) objectsIn(ctx context.Context, gvr schema.GroupVersionResource, place string, opts metav1.ListOptions, fn func(*unstructured.Unstructured)) error {
	store := h.stores[storeKey{gvr: gvr}]
	if store == nil {
		store = h.stores[storeKey{gvr: gvr, namespace: place}]
	}
	if store == nil {
		return h.eachIn(ctx, gvr, place, opts, fn)
	}
	for _, obj := range store.List() {
		if u, ok := obj.(*unstructured.Unstructured); ok && (place == "" || u.GetNamespace() == place) {
			fn(u)
		}
	}
	return nil
}

// each calls fn with every object of gvr in each place the history reads
// it, a page at a time, noting how that went, and returns why it couldn't
// list them all.
func (h *history) each(ctx context.Context, gvr schema.GroupVersionResource, opts metav1.ListOptions, fn func(*unstructured.Unstructured)) error {
	var errs []error
	for _, place := range h.places(gvr.Resource) {
		err := h.eachIn(ctx, gvr, place, opts, fn)
		h.note(gvr.Resource, place, err)
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}

// eachIn calls fn with every object of gvr in namespace ("" for all of
// them), a page at a time. A kind the cluster doesn't serve has nothing to
// read.
func (h *history) eachIn(ctx context.Context, gvr schema.GroupVersionResource, namespace string, opts metav1.ListOptions, fn func(*unstructured.Unstructured)) error {
	opts.Limit = historyPage
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		page, err := h.listPage(ctx, gvr, namespace, opts)
		if apierrors.IsNotFound(err) {
			return nil
		}
		if err != nil {
			if !apierrors.IsForbidden(err) && ctx.Err() == nil {
				h.logger.Debug().Err(err).Str("resource", gvr.Resource).Str("namespace", namespace).Msg("Couldn't read this kind's history")
			}
			return err
		}
		for i := range page.Items {
			fn(&page.Items[i])
		}
		opts.Continue = page.GetContinue()
		if opts.Continue == "" {
			return nil
		}
	}
}

func (h *history) listPage(ctx context.Context, gvr schema.GroupVersionResource, namespace string, opts metav1.ListOptions) (*unstructured.UnstructuredList, error) {
	ctx, cancel := context.WithTimeout(ctx, listTimeout)
	defer cancel()
	return h.client.Resource(gvr).Namespace(namespace).List(ctx, opts)
}

func newWorkload(kind, resource string, u *unstructured.Unstructured) *workload {
	w := &workload{
		kind: kind, resource: resource, uid: string(u.GetUID()), namespace: u.GetNamespace(), name: u.GetName(),
		created: u.GetCreationTimestamp().UTC(), writes: writesOf(u),
	}
	w.creator = creator(kind, w.created, w.writes)
	return w
}

// templateWrites are the writes by managers that own part of the pod
// template.
func (w *workload) templateWrites() []write {
	var out []write
	for _, e := range w.writes {
		if e.template {
			out = append(out, e)
		}
	}
	return out
}

// writer is the field manager that wrote the pod template of a revision
// made at at, after the workload: of those that own part of it, the one
// whose last write is closest (closest), or "" when that can't be told.
// The creator's write goes after another's as close when it may be the
// one that made the workload.
func (w *workload) writer(at time.Time) string {
	return closest(w.templateWrites(), at, madeIt(w.creator, w.created))
}

// lastTemplateWrite is when a manager that owns part of the pod template
// last wrote it, and which, or "" when several did then (latest).
func (w *workload) lastTemplateWrite() (at time.Time, by string, ok bool) {
	return latest(w.templateWrites(), madeIt(w.creator, w.created))
}

// podSpec reads the pod spec at path in u.
func podSpec(u *unstructured.Unstructured, path ...string) (*corev1.PodSpec, bool) {
	m, ok, _ := unstructured.NestedMap(u.Object, path...)
	if !ok {
		return nil, false
	}
	var spec corev1.PodSpec
	if runtime.DefaultUnstructuredConverter.FromUnstructured(m, &spec) != nil {
		return nil, false
	}
	return &spec, true
}

// controller is the UID of u's controller of kind, or "".
func controller(u *unstructured.Unstructured, kind string) string {
	for _, ref := range u.GetOwnerReferences() {
		if ref.Controller != nil && *ref.Controller && ref.Kind == kind {
			return string(ref.UID)
		}
	}
	return ""
}

// owned keeps the revisions of each workload that the history needs: those
// made after since, and the newest of the earlier ones, which the first of
// those changed from. A ReplicaSet brought back by a rollback is always
// kept, since its later revision can be recent. A workload with no recent
// revision has no change to tell and keeps none (prune).
type owned map[string][]revision

// add adds revisions of a workload as they are listed. Until all are in,
// it keeps the newest old one, since a recent one can come after it.
func (o owned) add(uid string, revs []revision, since time.Time) {
	o[uid] = pruneOld(append(o[uid], revs...), since)
}

// prune drops, once all are in, what no change needs (see prune).
func (o owned) prune(since time.Time) {
	for uid, revs := range o {
		if revs = prune(revs, since); len(revs) == 0 {
			delete(o, uid)
		} else {
			o[uid] = revs
		}
	}
}

// prune drops all but the newest of the old revisions made once, and all
// of them when none is recent: no change is told then, so none of their
// pod templates is needed while the rest of the history is read. Which
// revisions were made once must be known: a ReplicaSet says so, a
// ControllerRevision only next to the others (controllerRevisions).
func prune(revs []revision, since time.Time) []revision {
	revs = pruneOld(revs, since)
	if !slices.ContainsFunc(revs, func(r revision) bool { return !old(r, since) }) {
		return nil
	}
	return revs
}

// pruneOld drops all but the newest of the old revisions made once: a
// later revision is always made later, so they come before every recent
// one.
func pruneOld(revs []revision, since time.Time) []revision {
	keep := int64(-1)
	for _, r := range revs {
		if old(r, since) && r.number > keep {
			keep = r.number
		}
	}
	return slices.DeleteFunc(revs, func(r revision) bool { return old(r, since) && r.number != keep })
}

func old(r revision, since time.Time) bool { return r.first && r.made.Before(since) }

// replicaSets reads each Deployment's revisions from its ReplicaSets.
func (h *history) replicaSets(ctx context.Context, workloads map[string]*workload) (owned, error) {
	out := owned{}
	err := h.each(ctx, gvrReplicaSets, metav1.ListOptions{}, func(u *unstructured.Unstructured) {
		uid := controller(u, "Deployment")
		if workloads[uid] == nil {
			return
		}
		tmpl, ok, _ := unstructured.NestedMap(u.Object, "spec", "template")
		current, err := strconv.ParseInt(u.GetAnnotations()[revisionAnnotation], 10, 64)
		if !ok || err != nil {
			return
		}
		// The controller adds the hash label to the ReplicaSet's copy.
		unstructured.RemoveNestedField(tmpl, "metadata", "labels", "pod-template-hash")
		numbers := []int64{current}
		for _, s := range strings.Split(u.GetAnnotations()[revisionHistoryAnnotation], ",") {
			if n, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64); err == nil {
				numbers = append(numbers, n)
			}
		}
		first := slices.Min(numbers)
		var lastWrite time.Time
		for _, e := range u.GetManagedFields() {
			if e.Subresource == "" && e.Time != nil && controllerManagers[e.Manager] && e.Time.After(lastWrite) {
				lastWrite = e.Time.UTC()
			}
		}
		revs := make([]revision, 0, len(numbers))
		for _, n := range numbers {
			revs = append(revs, revision{
				number: n, template: tmpl, made: u.GetCreationTimestamp().UTC(), first: n == first,
				cause: u.GetAnnotations()[changeCauseAnnotation], lastWrite: lastWrite,
			})
		}
		out.add(uid, revs, h.since)
	})
	out.prune(h.since)
	return out, err
}

// controllerRevisions reads each StatefulSet's and DaemonSet's revisions
// from its ControllerRevisions, whose data is a patch that replaces the
// pod template.
func (h *history) controllerRevisions(ctx context.Context, workloads map[string]*workload) (owned, error) {
	out := owned{}
	err := h.each(ctx, gvrControllerRevisions, metav1.ListOptions{}, func(u *unstructured.Unstructured) {
		uid := controller(u, "StatefulSet")
		if uid == "" {
			uid = controller(u, "DaemonSet")
		}
		if workloads[uid] == nil {
			return
		}
		number, ok, _ := unstructured.NestedInt64(u.Object, "revision")
		tmpl, found, _ := unstructured.NestedMap(u.Object, "data", "spec", "template")
		if !ok || !found {
			return
		}
		delete(tmpl, "$patch")
		// All of a workload's are needed before any can be dropped (prune).
		out[uid] = append(out[uid], revision{number: number, template: tmpl, made: u.GetCreationTimestamp().UTC(), first: true})
	})
	// A ControllerRevision brought back by a rollback takes the new
	// revision's number and keeps no note of its old one: it is the one
	// made before a revision with a lower number.
	for _, revs := range out {
		slices.SortFunc(revs, func(a, b revision) int { return compareInt(a.number, b.number) })
		var latest time.Time
		for i := range revs {
			if revs[i].made.Before(latest) {
				revs[i].first = false
			}
			if revs[i].made.After(latest) {
				latest = revs[i].made
			}
		}
	}
	out.prune(h.since)
	return out, err
}

func compareInt(a, b int64) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	}
	return 0
}

// revisionChanges are the changes a workload's revisions tell of: each
// revision changed its pod template from the one before.
func (h *history) revisionChanges(w *workload, revs []revision, source string) []pending {
	if w == nil || len(revs) == 0 {
		return nil
	}
	slices.SortFunc(revs, func(a, b revision) int { return compareInt(a.number, b.number) })
	times, by := revisionTimes(w, revs)
	newest := len(revs) - 1
	var out []pending
	for i, r := range revs {
		at := times[i]
		if at.IsZero() || !at.After(h.since) {
			continue
		}
		if i == 0 && r.first && r.made.Sub(w.created).Abs() <= attributionWindow {
			// Made with the workload: its "created" change says so.
			continue
		}
		out = append(out, pending{at: at, build: func() []Change {
			c := Change{
				Time: at, Action: "updated", Group: "apps", Resource: w.resource, Kind: w.kind,
				Namespace: w.namespace, Name: w.name, UID: w.uid, Source: source, Revision: r.number, Manager: by[i],
				// A revision a rollback brought back is dated by revisionTimes' estimate.
				TimeEstimated: !r.first,
			}
			if i == 0 || revs[i-1].number != r.number-1 {
				// What it changed from was cleaned up (revisionHistoryLimit):
				// the one before on record is older.
				c.FieldsUnknown, c.NoRevert = true, NoRevertUnknown
				c.Cause = r.cause
				return []Change{c}
			}
			prev := revs[i-1]
			c.Fields, c.Truncated = Diff(templateObject(prev.template), templateObject(r.template), false)
			if len(c.Fields) == 0 {
				return nil
			}
			if r.cause != prev.cause {
				c.Cause = r.cause
			}
			if i == newest {
				c.Undo, c.NoRevert = undoRevision(w.kind, prev.template, r.template)
				c.Revertible = c.Undo != nil
			} else {
				c.NoRevert = NoRevertSuperseded
			}
			return []Change{c}
		}})
	}
	return out
}

// revisionTimes works out when each revision, in order, rolled out, and
// by which field manager when that can be told; a zero time when it can't.
//
// A revision whose ReplicaSet or ControllerRevision was made for it
// rolled out then. One that a rollback brought back did so after the one
// before: the newest of those when a manager that owns the template last
// wrote it, an older one when the controller scaled down the ReplicaSet
// before it, at the end of that rollout. The newest revision's manager is
// the one that wrote the template about then; Kubernetes keeps no
// manager for older revisions.
func revisionTimes(w *workload, revs []revision) ([]time.Time, []string) {
	times := make([]time.Time, len(revs))
	by := make([]string, len(revs))
	newest := len(revs) - 1
	var prev time.Time // the last time known so far
	for i, r := range revs {
		switch {
		case r.first:
			times[i] = r.made
		case i == newest:
			if at, manager, ok := w.lastTemplateWrite(); ok && at.After(prev) {
				times[i], by[i] = at, manager
			}
		case i > 0 && revs[i-1].lastWrite.After(prev):
			next := revs[i+1]
			if !next.first || revs[i-1].lastWrite.Before(next.made) {
				times[i] = revs[i-1].lastWrite
			}
		}
		if i == newest && r.first {
			by[i] = w.writer(times[i])
		}
		if !times[i].IsZero() {
			prev = times[i]
		}
	}
	return times, by
}

// templateObject is an object holding only the pod template t, for Diff.
func templateObject(t map[string]any) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{"spec": map[string]any{"template": t}}}
}

// config reads when the ConfigMaps and Secrets in refs were created and
// last written. Their managed fields say when and by whom, not what they
// held before, so an update has no fields and can't be undone. They are
// read from the recorder's stores; without one, listed (Helm's records,
// which are Secrets too and can be large, left out).
func (h *history) config(ctx context.Context, refs map[ConfigRef]map[string]bool) []pending {
	if len(refs) == 0 {
		return nil
	}
	var out []pending
	read := func(gvr schema.GroupVersionResource, kind string, opts metav1.ListOptions) {
		h.objects(ctx, gvr, opts, func(u *unstructured.Unstructured) {
			if !refs[ConfigRef{Resource: gvr.Resource, Name: u.GetName()}][u.GetNamespace()] {
				return
			}
			if t, _ := u.Object["type"].(string); kind == "Secret" && skippedSecretTypes[t] {
				return
			}
			for _, c := range metadataChanges(gvr, kind, u, h.since) {
				out = append(out, pending{at: c.Time, build: func() []Change { return []Change{c} }})
			}
		})
	}
	read(gvrConfigMaps, "ConfigMap", metav1.ListOptions{})
	read(gvrSecrets, "Secret", metav1.ListOptions{FieldSelector: "type!=helm.sh/release.v1"})
	return out
}

// metadataChanges are the changes u's metadata tells of after since: its
// creation, and its last write when that came later.
func metadataChanges(gvr schema.GroupVersionResource, kind string, u *unstructured.Unstructured, since time.Time) []Change {
	base := Change{
		Group: gvr.Group, Resource: gvr.Resource, Kind: kind, Namespace: u.GetNamespace(), Name: u.GetName(),
		UID: string(u.GetUID()), Source: SourceMetadata,
	}
	created := u.GetCreationTimestamp().UTC()
	writes := writesOf(u)
	var out []Change
	if created.After(since) {
		c := base
		c.Time, c.Action, c.Manager = created, "created", creator(kind, created, writes)
		out = append(out, c)
	}
	// Entries keep whole seconds, so the write that made it can read a
	// second later than its creation.
	if at, by, ok := latest(writes); ok && at.After(since) && at.Sub(created) > time.Second {
		c := base
		c.Time, c.Action, c.Manager = at, "updated", by
		c.FieldsUnknown, c.NoRevert = true, NoRevertUnknown
		out = append(out, c)
	}
	return out
}
