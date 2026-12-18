// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package changes records what people and tools change in a cluster:
// each update to a workload, service, ingress, config or autoscaler, with
// the fields that changed and the field manager that changed them. The
// API server keeps only the current version of an object, so the record
// starts when KubeGlass starts watching; before that, it has what the
// cluster keeps of its own past (history.go): rollouts, Helm releases and
// when config was last written.
package changes

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"helm.sh/helm/v4/pkg/release/common"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/dynamic/dynamicinformer"
	"k8s.io/client-go/tools/cache"

	"github.com/kubeglass/kubeglass/internal/util"
)

type watchedKind struct {
	gvr  schema.GroupVersionResource
	kind string
}

// watched are the kinds people change on purpose. Pods, ReplicaSets and
// Jobs are made by controllers from these, and their churn would bury the
// changes behind it.
var watched = []watchedKind{
	{schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}, "Deployment"},
	{schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "statefulsets"}, "StatefulSet"},
	{schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "daemonsets"}, "DaemonSet"},
	{schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "cronjobs"}, "CronJob"},
	{schema.GroupVersionResource{Version: "v1", Resource: "services"}, "Service"},
	{schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"}, "Ingress"},
	{schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}, "ConfigMap"},
	{schema.GroupVersionResource{Version: "v1", Resource: "secrets"}, "Secret"},
	{schema.GroupVersionResource{Group: "autoscaling", Version: "v2", Resource: "horizontalpodautoscalers"}, "HorizontalPodAutoscaler"},
}

// helmReleaseAnnotation names the Helm release an object is part of.
const helmReleaseAnnotation = "meta.helm.sh/release-name"

// skippedSecretTypes hold tool state rather than configuration: Helm's
// release records change with every release, which the workloads show.
var skippedSecretTypes = map[string]bool{
	"helm.sh/release.v1":                  true,
	"kubernetes.io/service-account-token": true,
	"bootstrap.kubernetes.io/token":       true,
}

// digestPrefix marks a value replaced by its hash: every Secret value, and
// ConfigMap values too long to show. The hash tells that it changed
// without keeping it.
const digestPrefix = "\x00sha256:"

// bigValue is the length past which a ConfigMap value is kept as a hash.
const bigValue = 2048

func digest(v string) string {
	sum := sha256.Sum256([]byte(v))
	return fmt.Sprintf("%s%s:%d", digestPrefix, hex.EncodeToString(sum[:8]), len(v))
}

// Recorder follows the watched kinds in one cluster and adds their changes
// to a Log.
type Recorder struct {
	log    *Log
	client dynamic.Interface
	logger zerolog.Logger
	// keep, when set, has the recorder read what the cluster keeps of the
	// past that long back once its watches have started; helm, when set
	// too, includes Helm's release records.
	keep time.Duration
	helm *HelmClients
	// releases are the Helm records to read, as Helm writes them.
	releases chan helmRecord
	// hints, when set, are the namespaces to record first, for the kinds
	// it may not list in every namespace, and hintsChanged says when they
	// change (WithNamespaces).
	hints        func() []string
	hintsChanged <-chan struct{}

	mu sync.Mutex
	// hpas hold the cluster's HorizontalPodAutoscalers, by the namespace
	// their watch is of ("" for the whole cluster), set as the watches are
	// made.
	hpas map[string]cache.Indexer
	// scope is where it records each kind and reads its records.
	scope *scope
	// read notes, by key and place ("" for the whole cluster), whether the
	// cluster's records were read there.
	read map[string]map[string]bool
}

// NewRecorder returns a recorder that watches with client and writes to log.
func NewRecorder(client dynamic.Interface, log *Log, logger zerolog.Logger) *Recorder {
	return &Recorder{log: log, client: client, logger: logger, hpas: map[string]cache.Indexer{}}
}

// WithHistory has the recorder add to its log what the cluster keeps of
// the last keep: when its watches have started, and for Helm (when helm
// isn't nil) each time Helm writes a release record.
func (r *Recorder) WithHistory(keep time.Duration, helm *HelmClients) *Recorder {
	r.keep, r.helm = keep, helm
	return r
}

// WithNamespaces has the recorder look first at the namespaces hints
// gives, each time it works out where to record a kind it may not list
// in every namespace: those the cluster's settings limit it to, and the
// kubeconfig context's. Each time changed delivers, it works that out
// again soon (rescopeGap) for the namespaces new to it, rather than at the
// next round. changed may be nil.
func (r *Recorder) WithNamespaces(hints func() []string, changed <-chan struct{}) *Recorder {
	r.hints, r.hintsChanged = hints, changed
	return r
}

func (r *Recorder) history(stores map[storeKey]cache.Store, only string) *history {
	r.mu.Lock()
	sc := r.scope
	r.mu.Unlock()
	return &history{client: r.client, helm: r.helm, since: time.Now().Add(-r.keep), logger: r.logger, stores: stores, scope: sc, only: only}
}

// How long the recorder waits for its watches to sync before it reads the
// cluster's history anyway, and how long it gives that read.
var (
	syncTimeout    = 2 * time.Minute
	historyTimeout = 5 * time.Minute
)

// namespaceWatch is the recorder's watch of one namespace, for the kinds
// it may not watch in every namespace.
type namespaceWatch struct {
	kinds   []string
	factory dynamicinformer.DynamicSharedInformerFactory
	stop    context.CancelFunc
}

// Run follows the watched kinds until ctx ends: in the whole cluster, or,
// for a kind the client may not list cluster-wide, in each namespace of a
// bounded set it may list it in (scope.go), worked out again every
// rescopeEvery and soon after the hints change. The log says which kinds
// it records nowhere and which in some namespaces only (SetRecorded).
func (r *Recorder) Run(ctx context.Context) {
	kinds := listedKinds(r.keep > 0, r.keep > 0 && r.helm != nil)
	everywhere, limited := r.probe(ctx, kinds)
	if ctx.Err() != nil {
		return
	}
	if r.keep > 0 && r.helm != nil {
		r.releases = make(chan helmRecord, 64)
	}

	// What it may watch everywhere is watched first: working out the
	// namespaces for the rest takes a review of each in a large cluster.
	factory := dynamicinformer.NewDynamicSharedInformerFactory(r.client, 0)
	for _, k := range watched {
		if everywhere[k.gvr.Resource] {
			r.watch(factory, k, "")
		}
	}
	factory.Start(ctx.Done())
	watches := map[string]*namespaceWatch{}
	defer func() {
		factory.Shutdown()
		for ns, w := range watches {
			r.unwatch(ns, w)
		}
	}()
	find := &finder{client: r.client, hints: r.hints, logger: r.logger}
	sc := find.find(ctx, limited, false)
	if ctx.Err() != nil {
		return
	}
	found := time.Now()
	r.mu.Lock()
	r.scope = sc
	r.mu.Unlock()
	r.rewatch(ctx, watches, sc)
	r.setRecorded(sc)
	if r.keep > 0 {
		// After the watches have started, so that a change made meanwhile
		// is seen by one or the other; the log tells when it is both.
		r.log.SetHistory(HistoryReading, nil, nil)
		syncCtx, cancel := context.WithTimeout(ctx, syncTimeout)
		stores := map[storeKey]cache.Store{}
		r.synced(ctx, syncCtx, stores, factory, "")
		for ns, w := range watches {
			r.synced(ctx, syncCtx, stores, w.factory, ns)
		}
		cancel()
		if ctx.Err() == nil {
			r.readHistory(ctx, stores, "")
		}
		if r.releases != nil {
			util.SafeGoNamed("helm-history", func() { r.readReleases(ctx) })
		}
	}
	if len(limited) == 0 {
		<-ctx.Done()
		return
	}
	tick := time.NewTicker(rescopeEvery)
	defer tick.Stop()
	// soon is set while a round for changed hints waits for rescopeGap.
	var soon <-chan time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			r.rescope(ctx, find, limited, watches, false)
			found = time.Now()
		case <-r.hintsChanged:
			if soon == nil {
				soon = time.After(time.Until(found.Add(rescopeGap)))
			}
		case <-soon:
			soon = nil
			r.rescope(ctx, find, limited, watches, true)
			found = time.Now()
		}
	}
}

// probe lists each of kinds in the whole cluster, once per resource. It
// returns the keys the client may list so, and the kinds it may not. A
// kind the cluster doesn't serve is neither.
func (r *Recorder) probe(ctx context.Context, kinds []listed) (map[string]bool, []listed) {
	everywhere := map[string]bool{}
	var limited []listed
	errs := map[schema.GroupVersionResource]error{}
	for _, l := range kinds {
		err, done := errs[l.gvr]
		if !done {
			pctx, cancel := context.WithTimeout(ctx, probeTimeout)
			_, err = r.client.Resource(l.gvr).List(pctx, metav1.ListOptions{Limit: 1})
			cancel()
			errs[l.gvr] = err
			if err != nil && !apierrors.IsForbidden(err) && !apierrors.IsNotFound(err) && ctx.Err() == nil {
				r.logger.Warn().Err(err).Str("resource", l.gvr.Resource).Msg("Couldn't list this kind; not recording changes to it")
			}
		}
		switch {
		case err == nil:
			everywhere[l.key] = true
		case apierrors.IsForbidden(err):
			limited = append(limited, l)
		}
	}
	return everywhere, limited
}

// watch has factory's informer for k follow its changes, the ones in
// namespace when the factory is for one ("" for the whole cluster).
func (r *Recorder) watch(factory dynamicinformer.DynamicSharedInformerFactory, k watchedKind, namespace string) {
	inf := factory.ForResource(k.gvr).Informer()
	if err := inf.SetTransform(trimmer(k.kind)); err != nil {
		r.logger.Warn().Err(err).Msg("Change recorder transform not set")
	}
	if k.kind == "HorizontalPodAutoscaler" {
		r.mu.Lock()
		r.hpas[namespace] = inf.GetIndexer()
		r.mu.Unlock()
	}
	if _, err := inf.AddEventHandler(r.handler(k)); err != nil {
		r.logger.Warn().Err(err).Str("resource", k.gvr.Resource).Msg("Not recording changes to this kind")
	}
}

// rewatch makes watches what sc says: a watch of each namespace of the
// set with the watched kinds it lists there, and none of the others. A
// namespace whose kinds change is watched afresh.
func (r *Recorder) rewatch(ctx context.Context, watches map[string]*namespaceWatch, sc *scope) {
	want := map[string][]watchedKind{}
	for _, ns := range sc.set {
		keys := sc.kindsIn(ns)
		for _, k := range watched {
			if slices.Contains(keys, k.gvr.Resource) {
				want[ns] = append(want[ns], k)
			}
		}
	}
	for ns, w := range watches {
		if !slices.Equal(w.kinds, resources(want[ns])) {
			r.unwatch(ns, w)
			delete(watches, ns)
		}
	}
	var started []string
	for ns, kinds := range want {
		if watches[ns] != nil {
			continue
		}
		wctx, cancel := context.WithCancel(ctx)
		factory := dynamicinformer.NewFilteredDynamicSharedInformerFactory(r.client, 0, ns, nil)
		for _, k := range kinds {
			r.watch(factory, k, ns)
		}
		factory.Start(wctx.Done())
		watches[ns] = &namespaceWatch{kinds: resources(kinds), factory: factory, stop: cancel}
		started = append(started, ns)
	}
	if len(started) > 0 {
		slices.Sort(started)
		r.logger.Debug().Strs("namespaces", started).Msg("Recording changes in these namespaces, one at a time")
	}
}

func resources(kinds []watchedKind) []string {
	out := make([]string, 0, len(kinds))
	for _, k := range kinds {
		out = append(out, k.gvr.Resource)
	}
	return out
}

// unwatch stops w, the watch of namespace, and waits for it to end.
func (r *Recorder) unwatch(namespace string, w *namespaceWatch) {
	w.stop()
	w.factory.Shutdown()
	r.mu.Lock()
	delete(r.hpas, namespace)
	r.mu.Unlock()
}

// setRecorded tells the log which watched kinds sc records nowhere, and
// which in some namespaces only.
func (r *Recorder) setRecorded(sc *scope) {
	none, partly := sc.partly(resources(watched))
	r.log.SetRecorded(none, partly)
}

// synced waits, until syncCtx ends, for factory's watches to sync, and
// adds the stores of those that did to stores, as namespace's.
func (r *Recorder) synced(ctx, syncCtx context.Context, stores map[storeKey]cache.Store, factory dynamicinformer.DynamicSharedInformerFactory, namespace string) {
	for gvr, ok := range factory.WaitForCacheSync(syncCtx.Done()) {
		if ok {
			stores[storeKey{gvr: gvr, namespace: namespace}] = factory.ForResource(gvr).Informer().GetStore()
		} else if ctx.Err() == nil {
			r.logger.Warn().Str("resource", gvr.Resource).Str("namespace", namespace).Msg("This kind's watch hadn't synced; listing it to read the cluster's history")
		}
	}
}

// readHistory adds to the log what the cluster's records say changed: all
// of them, or with only, those in that namespace.
func (r *Recorder) readHistory(ctx context.Context, stores map[storeKey]cache.Store, only string) {
	hctx, cancel := context.WithTimeout(ctx, historyTimeout)
	defer cancel()
	h := r.history(stores, only)
	seeded := r.log.Seed(h.read(hctx))
	if hctx.Err() != nil && ctx.Err() == nil {
		r.logger.Warn().Str("namespace", only).Msg("Reading the cluster's history took too long; what was read is kept")
	}
	r.noteRead(h, only == "", only)
	r.logger.Debug().Int("changes", len(seeded)).Str("namespace", only).Strs("unread", h.unread).Msg("Read the cluster's history")
}

// noteRead takes in what h noted of reading the cluster's records, afresh
// when it read them all, and tells the log what was read. A read of only
// one namespace counts for the kinds read one namespace at a time: the
// others were read in the whole cluster.
func (r *Recorder) noteRead(h *history, afresh bool, only string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if afresh || r.read == nil {
		r.read = map[string]map[string]bool{}
	}
	for key, byPlace := range h.notes {
		if only != "" && !r.scope.limited[key] {
			continue
		}
		if r.read[key] == nil {
			r.read[key] = map[string]bool{}
		}
		for place, err := range byPlace {
			r.read[key][place] = err == nil
		}
	}
	r.setHistoryLocked()
}

// setHistoryLocked tells the log what of the cluster's records were read,
// in the namespaces the scope reads them in now.
func (r *Recorder) setHistoryLocked() {
	var unread []string
	var partly []Partly
	for key, byPlace := range r.read {
		if !r.scope.limited[key] {
			if ok, seen := byPlace[""]; seen && !ok {
				unread = append(unread, key)
			}
			continue
		}
		var in []string
		for _, ns := range r.scope.in[key] {
			if byPlace[ns] {
				in = append(in, ns)
			}
		}
		if len(in) == 0 {
			unread = append(unread, key)
			continue
		}
		left := r.scope.leftOut[key]
		partly = append(partly, Partly{Resource: key, Namespaces: in, LeftOut: slices.Clone(left), LeftOutCount: len(left)})
	}
	slices.SortFunc(partly, func(a, b Partly) int { return strings.Compare(a.Resource, b.Resource) })
	r.log.SetHistory(HistoryDone, unread, partly)
}

// rescope works out the scope again, watches what it says, and reads the
// cluster's records in each namespace it lists more kinds in than before.
// With onlyNew it checks only namespaces new to find.
func (r *Recorder) rescope(ctx context.Context, find *finder, limited []listed, watches map[string]*namespaceWatch, onlyNew bool) {
	next := find.find(ctx, limited, onlyNew)
	if ctx.Err() != nil {
		return
	}
	r.mu.Lock()
	prev := r.scope
	r.scope = next
	for _, byPlace := range r.read {
		for place := range byPlace {
			if place != "" && !slices.Contains(next.set, place) {
				delete(byPlace, place)
			}
		}
	}
	r.mu.Unlock()
	r.rewatch(ctx, watches, next)
	r.setRecorded(next)
	if r.keep == 0 {
		return
	}
	for _, ns := range next.set {
		before := prev.kindsIn(ns)
		if !slices.ContainsFunc(next.kindsIn(ns), func(k string) bool { return !slices.Contains(before, k) }) {
			continue
		}
		stores := map[storeKey]cache.Store{}
		if w := watches[ns]; w != nil {
			syncCtx, cancel := context.WithTimeout(ctx, syncTimeout)
			r.synced(ctx, syncCtx, stores, w.factory, ns)
			cancel()
		}
		if ctx.Err() != nil {
			return
		}
		r.readHistory(ctx, stores, ns)
	}
	r.mu.Lock()
	r.setHistoryLocked()
	r.mu.Unlock()
}

// readReleases reads each revision Helm writes a record of, as it does,
// until ctx ends.
func (r *Recorder) readReleases(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case rec := <-r.releases:
			hctx, cancel := context.WithTimeout(ctx, listTimeout)
			h := r.history(nil, "")
			r.log.Seed(h.helmVersion(hctx, rec.namespace, rec.release, rec.version))
			cancel()
			if len(h.notes) > 0 {
				r.noteRead(h, false, "")
			}
		}
	}
}

// helmWrote notes that Helm wrote u, one of its release records: a new
// revision, or one that failed or was uninstalled. Marking a revision
// superseded or deployed says nothing a change would.
func (r *Recorder) helmWrote(u *unstructured.Unstructured, created bool) {
	labels := u.GetLabels()
	version, err := strconv.Atoi(labels["version"])
	if r.releases == nil || labels["owner"] != "helm" || labels["name"] == "" || err != nil {
		return
	}
	if status := labels["status"]; !created && status != string(common.StatusFailed) && status != string(common.StatusUninstalled) {
		return
	}
	select {
	case r.releases <- helmRecord{namespace: u.GetNamespace(), release: labels["name"], secret: u.GetName(), version: version}:
	default:
		r.logger.Debug().Str("release", labels["name"]).Msg("Too many Helm records at once; this one is read on the next start")
	}
}

func (r *Recorder) handler(k watchedKind) cache.ResourceEventHandler {
	return cache.ResourceEventHandlerDetailedFuncs{
		AddFunc: func(obj any, initial bool) {
			u, ok := obj.(*unstructured.Unstructured)
			switch {
			case !ok || initial:
			case isHelmRecord(k, u):
				r.helmWrote(u, true)
			case !skipped(k, u):
				c := r.change(k, u, "created", nil)
				c.Manager = madeBy(k.kind, u)
				c.Written = u.GetCreationTimestamp().UTC()
				r.log.Add(c)
			}
		},
		UpdateFunc: func(oldObj, newObj any) {
			before, ok1 := oldObj.(*unstructured.Unstructured)
			after, ok2 := newObj.(*unstructured.Unstructured)
			if !ok1 || !ok2 || before.GetResourceVersion() == after.GetResourceVersion() {
				return
			}
			if isHelmRecord(k, after) && before.GetLabels()["status"] != after.GetLabels()["status"] {
				r.helmWrote(after, false)
			}
			if skipped(k, after) {
				return
			}
			// The Deployment controller numbers a rollout as it makes its
			// ReplicaSet: in the same update after a relist, or just after.
			rev := revisionOf(after)
			numbered := k.kind == "Deployment" && rev != 0 && rev != revisionOf(before)
			fields, truncated := Diff(before, after, k.kind == "Secret")
			c := r.change(k, after, "updated", fields)
			if numbered && len(templatePairs(c)) == 0 {
				// The number is for the rollout seen just before.
				r.log.SetRevision(c.UID, rev, time.Now())
			}
			if len(fields) == 0 {
				return
			}
			by, sure := changedBy(before, after)
			scaler := ""
			if !sure && replicasOnly(fields) {
				// No entry says who set the replicas (k3s writes the scale
				// subresource's without a time), but the scale entry owns
				// them: a write of spec.replicas takes them from any other.
				scaler = scaleManager(after)
			}
			switch {
			case scaler != "":
				by = scaler
			case !sure && wroteLongBefore(after, by, c.Time):
				// The guess is the manager that wrote last, in the second
				// this change was made in; long before it was seen, it wasn't.
				by = ""
			}
			c.Manager = by
			if scaler == "" {
				// A scale entry named the manager because none dates the change; the
				// scaler's other entries are its other writes, not this one's time.
				c.Written = writtenBy(after, by)
			}
			if numbered && len(templatePairs(c)) > 0 {
				c.Revision = rev
			}
			c.Truncated = truncated
			c.Automatic = automatic(c)
			if scaler != "" {
				// A controller's scale (k3s's, as the autoscaler) is automatic
				// only when an autoscaler targets the object; a person's isn't.
				c.Automatic = c.Automatic && r.autoscaled(k, after)
			}
			if !c.Automatic {
				c.Undo, c.NoRevert = undoUpdate(k.kind, before, after)
				c.Revertible = c.Undo != nil
			}
			r.log.Add(c)
		},
		DeleteFunc: func(obj any) {
			if t, ok := obj.(cache.DeletedFinalStateUnknown); ok {
				obj = t.Obj
			}
			if u, ok := obj.(*unstructured.Unstructured); ok && !skipped(k, u) {
				// The object doesn't say who deleted it, only who last changed it.
				c := r.change(k, u, "deleted", nil)
				// Helm's: an uninstall deletes it (ChangeAuthor).
				c.Release = u.GetAnnotations()[helmReleaseAnnotation]
				c.Undo, c.NoRevert = undoDelete(k.kind, u)
				c.Revertible = c.Undo != nil
				r.log.MarkGone(c.UID)
				r.log.Add(c)
			}
		},
	}
}

func (r *Recorder) change(k watchedKind, u *unstructured.Unstructured, action string, fields []FieldChange) Change {
	return Change{
		Time:      time.Now().UTC(),
		Action:    action,
		Group:     k.gvr.Group,
		Resource:  k.gvr.Resource,
		Kind:      k.kind,
		Namespace: u.GetNamespace(),
		Name:      u.GetName(),
		UID:       string(u.GetUID()),
		Fields:    fields,
	}
}

func skipped(k watchedKind, u *unstructured.Unstructured) bool {
	t, _ := u.Object["type"].(string)
	return k.kind == "Secret" && skippedSecretTypes[t]
}

// isHelmRecord reports whether u is one of Helm's release records.
func isHelmRecord(k watchedKind, u *unstructured.Unstructured) bool {
	t, _ := u.Object["type"].(string)
	return k.kind == "Secret" && t == "helm.sh/release.v1"
}

// controllerManagers are the field managers the built-in controllers
// (the HorizontalPodAutoscaler's among them) write as: the upstream
// kube-controller-manager, which RKE2, k0s, kubeadm and the managed
// services (EKS, GKE, AKS) run, and the single binaries of k3s and
// MicroK8s (kubelite).
var controllerManagers = map[string]bool{"kube-controller-manager": true, "k3s": true, "kubelite": true}

// stateWriters are field managers that keep their own state in an object
// KubeGlass records, rewriting it as they work: cluster-autoscaler writes
// its status to kube-system/cluster-autoscaler-status on every loop, every
// 10 seconds by default.
var stateWriters = map[string]bool{"cluster-autoscaler": true}

// automatic reports changes controllers make on their own: an autoscaler
// setting a workload's replicas, or one keeping its state. The log marks a
// controller's repeated updates too (coalesce.go).
func automatic(c Change) bool {
	return controllerManagers[c.Manager] && replicasOnly(c.Fields) || stateWriters[c.Manager]
}

// OnlyReplicas reports whether c changed the replica count and nothing else: a scale.
func (c Change) OnlyReplicas() bool { return replicasOnly(c.Fields) }

func replicasOnly(fields []FieldChange) bool {
	for _, f := range fields {
		if f.Path != "spec.replicas" {
			return false
		}
	}
	return len(fields) > 0
}

// autoscaled reports whether a HorizontalPodAutoscaler in u's namespace
// targets u.
func (r *Recorder) autoscaled(k watchedKind, u *unstructured.Unstructured) bool {
	r.mu.Lock()
	indexer := r.hpas[""]
	if indexer == nil {
		indexer = r.hpas[u.GetNamespace()]
	}
	r.mu.Unlock()
	if indexer == nil {
		return false
	}
	hpas, _ := indexer.ByIndex(cache.NamespaceIndex, u.GetNamespace())
	for _, obj := range hpas {
		hpa, ok := obj.(*unstructured.Unstructured)
		if !ok {
			continue
		}
		ref, _, _ := unstructured.NestedStringMap(hpa.Object, "spec", "scaleTargetRef")
		gv, _ := schema.ParseGroupVersion(ref["apiVersion"])
		if ref["kind"] == k.kind && ref["name"] == u.GetName() && gv.Group == k.gvr.Group {
			return true
		}
	}
	return false
}

// scaleManager is the field manager of u's scale subresource, which
// autoscalers write through, or "".
func scaleManager(u *unstructured.Unstructured) string {
	for _, e := range u.GetManagedFields() {
		if e.Subresource == "scale" {
			return e.Manager
		}
	}
	return ""
}

// madeBy is the field manager that made u, seen made: the one with an
// entry then, or, when the watch delivers it later (after a relist) with
// others, its creator (creator).
func madeBy(kind string, u *unstructured.Unstructured) string {
	writes := writesOf(u)
	if by := settle(writes); by != "" {
		return by
	}
	return creator(kind, u.GetCreationTimestamp().UTC(), writes)
}

// changedBy is the field manager behind the step from before to after: the
// one whose entry is new or newer, and whether an entry said so. Entries
// have one-second times, so the latest time alone can't tell two changes
// in the same second apart. An entry without a time (k3s writes the scale
// subresource's so) says so only when it is new. When none does, it is a
// guess: a manager whose entry has the latest time, since the change was
// written in the second its manager last wrote in. Where several could
// be, the creator's entry from when it made the object and a controller's
// go after another's, and when that leaves several, none is named.
func changedBy(before, after *unstructured.Unstructured) (string, bool) {
	type key struct{ manager, operation, subresource string }
	was := map[key]*metav1.Time{}
	for _, e := range before.GetManagedFields() {
		if e.Subresource != "status" {
			was[key{e.Manager, string(e.Operation), e.Subresource}] = e.Time
		}
	}
	var newer, timed []write
	var appeared string
	for _, e := range after.GetManagedFields() {
		if e.Subresource == "status" {
			continue
		}
		prev, ok := was[key{e.Manager, string(e.Operation), e.Subresource}]
		if e.Time == nil {
			if !ok && appeared == "" {
				appeared = e.Manager
			}
			continue
		}
		w := write{manager: e.Manager, at: e.Time.UTC()}
		timed = append(timed, w)
		if !ok || prev == nil || e.Time.After(prev.Time) {
			newer = append(newer, w)
		}
	}
	// One write changes one entry; more changed when the watch missed a
	// write in between.
	if _, by, ok := latest(newer, isController); ok {
		return by, by != ""
	}
	if appeared != "" {
		return appeared, true
	}
	created := after.GetCreationTimestamp().UTC()
	_, by, _ := latest(timed, madeIt(creator(after.GetKind(), created, writesOf(after)), created), isController)
	return by, false
}

// guessSlack is how long after its manager's last write a change can be
// seen and still be put down to it: the watch delivers in seconds.
const guessSlack = time.Minute

// wroteLongBefore reports whether manager's last timed write of u is more
// than guessSlack before seen.
func wroteLongBefore(u *unstructured.Unstructured, manager string, seen time.Time) bool {
	at := writtenBy(u, manager)
	return manager != "" && !at.IsZero() && seen.Sub(at) > guessSlack
}

// writtenBy is when manager last wrote u, by its managed-fields entry, or
// zero when it has none with a time.
func writtenBy(u *unstructured.Unstructured, manager string) time.Time {
	var at time.Time
	for _, e := range u.GetManagedFields() {
		if e.Manager == manager && e.Subresource != "status" && e.Time != nil && e.Time.After(at) {
			at = e.Time.UTC()
		}
	}
	return at
}

// revisionOf is a Deployment's revision, from its annotation, or 0.
func revisionOf(u *unstructured.Unstructured) int64 {
	n, _ := strconv.ParseInt(u.GetAnnotations()[revisionAnnotation], 10, 64)
	return n
}

// trimmer keeps what the recorder needs before the informer stores an
// object of kind: no status, no last-applied copies, managed-fields entries
// without their field lists, and hashes in place of Secret values and long
// ConfigMap values.
func trimmer(kind string) cache.TransformFunc {
	return func(obj any) (any, error) {
		if u, ok := obj.(*unstructured.Unstructured); ok {
			trim(kind, u)
		}
		return obj, nil
	}
}

func trim(kind string, u *unstructured.Unstructured) {
	delete(u.Object, "status")
	if a := u.GetAnnotations(); len(a) > 0 {
		for k := range a {
			// The revision is short and says which rollout a change was.
			if ignoredAnnotations[k] && k != revisionAnnotation {
				delete(a, k)
			}
		}
		u.SetAnnotations(a)
	}
	var keep []metav1.ManagedFieldsEntry
	for _, e := range u.GetManagedFields() {
		if e.Subresource != "status" {
			// The field lists are dropped, but who made a change is told
			// from which managers own part of the pod template, and the
			// selector (owns).
			e.FieldsV1 = ownedFields(owns(e))
			keep = append(keep, e)
		}
	}
	u.SetManagedFields(keep)

	switch kind {
	case "Secret":
		if t, _ := u.Object["type"].(string); skippedSecretTypes[t] {
			delete(u.Object, "data")
			delete(u.Object, "stringData")
			break
		}
		hashValues(u, "data", 0)
		hashValues(u, "stringData", 0)
	case "ConfigMap":
		hashValues(u, "data", bigValue)
		hashValues(u, "binaryData", 0)
	}
}

// hashValues replaces the string values under key longer than limit with
// their digest.
func hashValues(u *unstructured.Unstructured, key string, limit int) {
	m, ok := u.Object[key].(map[string]any)
	if !ok {
		return
	}
	for k, v := range m {
		if s, ok := v.(string); ok && len(s) > limit && !strings.HasPrefix(s, digestPrefix) {
			m[k] = digest(s)
		}
	}
}
