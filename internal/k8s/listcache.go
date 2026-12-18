// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"errors"
	"maps"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	corev1 "k8s.io/api/core/v1"
	storagev1 "k8s.io/api/storage/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/informers"
	"k8s.io/client-go/tools/cache"

	"github.com/kubeglass/kubeglass/internal/util"
)

// ListCache keeps the built-in resources the UI lists all the time in
// informers, one per cluster, identity and type, so lists come from memory
// and watches share one stream from the API server. An informer starts on
// first use and stops after cacheIdleTimeout without use.
//
// The informer lists cluster-wide as the request's identity. When that is
// forbidden (users who may only list some namespaces) or the type isn't
// cached, List and Subscribe report !ok and callers ask the API server.
type ListCache struct {
	mu      sync.Mutex
	entries map[string]*cacheEntry
	// down is when a probe of a cluster, as an identity, last got no
	// answer (answers), by clusterKey.
	down map[string]time.Time
	// retired is when the clients of each base ID KubeManager retired
	// were, which get no informers (stopBase).
	retired map[uint64]time.Time
}

// retiredInformersFor is how long the cache refuses retired clients:
// longer than any check that took them before can run.
const retiredInformersFor = time.Hour

// Tunables, variables so tests can shorten them.
var (
	cacheIdleTimeout = 10 * time.Minute
	cacheSyncTimeout = 20 * time.Second
	// cacheRetryAfter is how long a type whose list was refused is served
	// from the API server before the cache tries again.
	cacheRetryAfter = 2 * time.Minute
	// cacheUnauthorizedRetryAfter is that for a 401, which the next
	// request's credentials may not get.
	cacheUnauthorizedRetryAfter = time.Second
	// cacheMaxInformers bounds memory when many identities use the cache;
	// the least recently used idle informer makes room for a new one.
	cacheMaxInformers = 256
	// cacheProbeAfter is how long a first list may take before the cache
	// asks the API server for its version, to tell one that doesn't answer
	// from one that is slow: client-go's watch-list retries a refused
	// connection itself, so the informer never says so. cacheProbeTimeout
	// bounds that request.
	cacheProbeAfter   = 250 * time.Millisecond
	cacheProbeTimeout = 5 * time.Second
	// cacheDownFor is how long after a probe of a cluster got no answer
	// the informers started for it probe at once, without waiting
	// cacheProbeAfter.
	cacheDownFor = 10 * time.Second
)

// cachedResources are the types ListCache keeps.
var cachedResources = map[schema.GroupVersionResource]bool{
	{Version: "v1", Resource: "pods"}:                                                    true,
	{Version: "v1", Resource: "services"}:                                                true,
	{Version: "v1", Resource: "configmaps"}:                                              true,
	{Version: "v1", Resource: "secrets"}:                                                 true,
	{Version: "v1", Resource: "nodes"}:                                                   true,
	{Version: "v1", Resource: "namespaces"}:                                              true,
	{Version: "v1", Resource: "events"}:                                                  true,
	{Version: "v1", Resource: "persistentvolumeclaims"}:                                  true,
	{Version: "v1", Resource: "persistentvolumes"}:                                       true,
	{Version: "v1", Resource: "serviceaccounts"}:                                         true,
	{Version: "v1", Resource: "endpoints"}:                                               true,
	{Group: "apps", Version: "v1", Resource: "deployments"}:                              true,
	{Group: "apps", Version: "v1", Resource: "replicasets"}:                              true,
	{Group: "apps", Version: "v1", Resource: "statefulsets"}:                             true,
	{Group: "apps", Version: "v1", Resource: "daemonsets"}:                               true,
	{Group: "batch", Version: "v1", Resource: "jobs"}:                                    true,
	{Group: "batch", Version: "v1", Resource: "cronjobs"}:                                true,
	{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"}:                   true,
	{Group: "networking.k8s.io", Version: "v1", Resource: "networkpolicies"}:             true,
	{Group: "discovery.k8s.io", Version: "v1", Resource: "endpointslices"}:               true,
	{Group: "autoscaling", Version: "v2", Resource: "horizontalpodautoscalers"}:          true,
	{Group: "policy", Version: "v1", Resource: "poddisruptionbudgets"}:                   true,
	{Group: "storage.k8s.io", Version: "v1", Resource: "storageclasses"}:                 true,
	{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "roles"}:               true,
	{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "rolebindings"}:        true,
	{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterroles"}:        true,
	{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterrolebindings"}: true,
}

var storageClassesGVR = schema.GroupVersionResource{Group: "storage.k8s.io", Version: "v1", Resource: "storageclasses"}

// WaitsForConsumer says of c's storage classes whether each binds its
// claims once a pod that uses them is scheduled (volumeBindingMode
// WaitForFirstConsumer), and whether it is known, for status.Env. It reads
// them from the cache on its first call, waiting at most for ctx; classes
// c may not list are unknown.
func (lc *ListCache) WaitsForConsumer(ctx context.Context, c *Clients) func(class string) (waits, known bool) {
	var once sync.Once
	var modes map[string]bool
	return func(class string) (bool, bool) {
		once.Do(func() {
			objs, ok := lc.List(ctx, c, storageClassesGVR, "", nil, nil)
			if !ok {
				return
			}
			modes = make(map[string]bool, len(objs))
			for _, obj := range objs {
				if sc, ok := obj.(*storagev1.StorageClass); ok {
					modes[sc.Name] = sc.VolumeBindingMode != nil && *sc.VolumeBindingMode == storagev1.VolumeBindingWaitForFirstConsumer
				}
			}
		})
		waits, known := modes[class]
		return waits, known
	}
}

// IsCached reports whether ListCache keeps gvr.
func IsCached(gvr schema.GroupVersionResource) bool { return cachedResources[gvr] }

// CachedResources returns the types ListCache keeps, sorted.
func CachedResources() []schema.GroupVersionResource {
	out := make([]schema.GroupVersionResource, 0, len(cachedResources))
	for gvr := range cachedResources {
		out = append(out, gvr)
	}
	slices.SortFunc(out, func(a, b schema.GroupVersionResource) int { return strings.Compare(a.String(), b.String()) })
	return out
}

// Refused reports whether the cache has stopped serving gvr for c because
// listing it was refused (forbidden or not found), as opposed to still
// loading it or the credentials being refused (Failed).
func (lc *ListCache) Refused(c *Clients, gvr schema.GroupVersionResource) bool {
	if lc == nil || c == nil || !cachedResources[gvr] {
		return true
	}
	lc.mu.Lock()
	defer lc.mu.Unlock()
	e, ok := lc.entries[cacheKey(c, gvr)]
	return ok && e.failedAt.Load() != 0 && !e.unauthorized.Load()
}

// Failed reports whether the cache has stopped serving gvr for c, for now:
// its list was refused, or the credentials were (401), or it isn't a type
// the cache keeps. Requests then go to the API server.
func (lc *ListCache) Failed(c *Clients, gvr schema.GroupVersionResource) bool {
	if lc == nil || c == nil || !cachedResources[gvr] {
		return true
	}
	lc.mu.Lock()
	defer lc.mu.Unlock()
	e, ok := lc.entries[cacheKey(c, gvr)]
	return ok && e.failedAt.Load() != 0
}

var errNotCached = errors.New("not served from the cache")

type cacheEntry struct {
	informer cache.SharedIndexInformer
	stop     chan struct{}
	stopOnce sync.Once
	synced   chan struct{} // closed once the first list has arrived
	failed   chan struct{} // closed when the list is refused
	// unreachable is closed when the first list didn't reach the API server
	// (DNS, connection refused, TLS), as the informer or a probe tells
	// (sync): requests stop waiting for it and ask the API server, which
	// says so at once, while the informer keeps trying and serves again
	// once it has listed.
	unreachable     chan struct{}
	unreachableOnce sync.Once

	// scope and baseID are the entry's cacheKey: cacheScope and the
	// clients' BaseID.
	scope  string
	baseID uint64

	failedAt atomic.Int64 // unix nanoseconds; 0 while healthy
	// unauthorized is set when the list failed with a 401: the
	// credentials, which a credential plugin renews, not a refusal.
	unauthorized atomic.Bool
	lastUsed     atomic.Int64 // unix nanoseconds
	subs         atomic.Int32 // active Subscribe calls
}

func (e *cacheEntry) halt() { e.stopOnce.Do(func() { close(e.stop) }) }

func (e *cacheEntry) touch() { e.lastUsed.Store(time.Now().UnixNano()) }

// NewListCache returns an empty cache. Run stops idle informers.
func NewListCache() *ListCache {
	return &ListCache{entries: map[string]*cacheEntry{}, down: map[string]time.Time{}, retired: map[uint64]time.Time{}}
}

// Run stops informers that have been idle for cacheIdleTimeout, until ctx
// ends, and then stops them all.
func (lc *ListCache) Run(ctx context.Context) {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			lc.mu.Lock()
			for key, e := range lc.entries {
				e.halt()
				delete(lc.entries, key)
			}
			lc.mu.Unlock()
			return
		case <-tick.C:
			lc.evictIdle(time.Now())
		}
	}
}

func (lc *ListCache) evictIdle(now time.Time) {
	lc.mu.Lock()
	defer lc.mu.Unlock()
	for key, e := range lc.entries {
		if e.subs.Load() == 0 && now.Sub(time.Unix(0, e.lastUsed.Load())) > cacheIdleTimeout {
			e.halt()
			delete(lc.entries, key)
		}
	}
	for key, at := range lc.down {
		if now.Sub(at) > cacheDownFor {
			delete(lc.down, key)
		}
	}
}

// evictOldestLocked stops the least recently used informer without
// subscribers. lc.mu must be held.
func (lc *ListCache) evictOldestLocked() {
	oldestKey, oldest := "", int64(0)
	for key, e := range lc.entries {
		if used := e.lastUsed.Load(); e.subs.Load() == 0 && (oldestKey == "" || used < oldest) {
			oldestKey, oldest = key, used
		}
	}
	if oldestKey != "" {
		lc.entries[oldestKey].halt()
		delete(lc.entries, oldestKey)
	}
}

func cacheKey(c *Clients, gvr schema.GroupVersionResource) string {
	return cacheScope(c, gvr) + "\x00" + strconv.FormatUint(c.BaseID(), 10)
}

// cacheScope is what a cacheKey names but the clients' BaseID: informers
// of one scope with other IDs are for clients since rebuilt.
func cacheScope(c *Clients, gvr schema.GroupVersionResource) string {
	return clusterKey(c) + "\x00" + gvr.String()
}

// clusterKey names the cluster c talks to, and as whom.
func clusterKey(c *Clients) string {
	host := ""
	if c.Config != nil {
		host = c.Config.Host
	}
	return strings.Join([]string{c.Context, host, c.Identity()}, "\x00")
}

// stopRebuiltLocked stops the informers of scope started with clients
// other than those with base ID id: clients rebuilt since, maybe with
// other credentials for the same host. One with subscribers stays until
// evictIdle stops it, once they have gone. lc.mu must be held.
func (lc *ListCache) stopRebuiltLocked(scope string, id uint64) {
	for key, e := range lc.entries {
		if e.scope == scope && e.baseID != id && e.subs.Load() == 0 {
			e.halt()
			delete(lc.entries, key)
		}
	}
}

// stopBase stops the informers started with clients of base ID id, which
// KubeManager retired (RetiredClients): their context left the kubeconfig,
// or its entry changed. Those with subscribers stop too; their WebSockets
// are being closed. A nil cache has none.
func (lc *ListCache) stopBase(id uint64) {
	if lc == nil || id == 0 {
		return
	}
	lc.mu.Lock()
	defer lc.mu.Unlock()
	// A check that took the clients before (a slow cluster's background
	// check, a request in flight) doesn't start informers on them again
	// (entry). IDs are never used again, so an hour is plenty.
	now := time.Now()
	maps.DeleteFunc(lc.retired, func(_ uint64, at time.Time) bool { return now.Sub(at) > retiredInformersFor })
	lc.retired[id] = now
	for key, e := range lc.entries {
		if e.baseID == id {
			e.halt()
			delete(lc.entries, key)
		}
	}
}

// entry returns the informer for c and gvr, starting it if needed.
func (lc *ListCache) entry(c *Clients, gvr schema.GroupVersionResource) (*cacheEntry, error) {
	if !cachedResources[gvr] || c == nil || c.Clientset == nil {
		return nil, errNotCached
	}
	key := cacheKey(c, gvr)
	lc.mu.Lock()
	defer lc.mu.Unlock()
	if _, gone := lc.retired[c.BaseID()]; gone && c.BaseID() != 0 {
		return nil, errNotCached
	}
	if e, ok := lc.entries[key]; ok {
		failedAt := e.failedAt.Load()
		if failedAt == 0 {
			return e, nil
		}
		retryAfter := cacheRetryAfter
		if e.unauthorized.Load() {
			retryAfter = cacheUnauthorizedRetryAfter
		}
		if time.Since(time.Unix(0, failedAt)) < retryAfter {
			return nil, errNotCached
		}
		delete(lc.entries, key) // try again
	}

	if len(lc.entries) >= cacheMaxInformers {
		lc.evictOldestLocked()
	}
	factory := informers.NewSharedInformerFactoryWithOptions(c.Clientset, 0, informers.WithTransform(trimForCache))
	generic, err := factory.ForResource(gvr)
	if err != nil {
		return nil, errNotCached
	}
	e := &cacheEntry{
		informer:    generic.Informer(),
		stop:        make(chan struct{}),
		synced:      make(chan struct{}),
		failed:      make(chan struct{}),
		unreachable: make(chan struct{}),
		scope:       cacheScope(c, gvr),
		baseID:      c.BaseID(),
	}
	lc.stopRebuiltLocked(e.scope, e.baseID)
	e.touch()
	var failOnce sync.Once
	_ = e.informer.SetWatchErrorHandler(func(_ *cache.Reflector, err error) {
		// Without permission the informer would retry forever; serve this
		// identity from the API server instead for a while.
		if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) || apierrors.IsNotFound(err) {
			failOnce.Do(func() {
				e.unauthorized.Store(apierrors.IsUnauthorized(err))
				e.failedAt.Store(time.Now().UnixNano())
				close(e.failed)
				e.halt()
			})
			return
		}
		// No answer from the API server at all before the first list: the
		// requests waiting for it would wait cacheSyncTimeout for nothing.
		if !e.informer.HasSynced() && !isAPIStatus(err) {
			e.unreachableOnce.Do(func() { close(e.unreachable) })
		}
	})
	factory.Start(e.stop)
	probeAfter := cacheProbeAfter
	if at, ok := lc.down[clusterKey(c)]; ok && time.Since(at) < cacheDownFor {
		probeAfter = 0
	}
	util.SafeGoNamed("list-cache-sync", func() { lc.sync(e, c, probeAfter) })
	lc.entries[key] = e
	return e, nil
}

// sync closes e.synced once e's first list has arrived. When that takes
// longer than probeAfter, it asks whether the API server answers at all,
// and closes e.unreachable if it doesn't.
func (lc *ListCache) sync(e *cacheEntry, c *Clients, probeAfter time.Duration) {
	// cache.WaitForCacheSync checks every 100ms; a first request waits
	// on this, so check more often.
	tick := time.NewTicker(5 * time.Millisecond)
	defer tick.Stop()
	probe := time.After(probeAfter)
	for !e.informer.HasSynced() {
		select {
		case <-e.stop:
			return
		case <-probe:
			probe = nil
			util.SafeGoNamed("list-cache-probe", func() {
				if !lc.answers(c) {
					e.unreachableOnce.Do(func() { close(e.unreachable) })
				}
			})
		case <-tick.C:
		}
	}
	close(e.synced)
}

// answers reports whether c's API server answers a request for its
// version within cacheProbeTimeout, with the version or any status.
func (lc *ListCache) answers(c *Clients) bool {
	rc := c.Clientset.Discovery().RESTClient()
	if rc == nil {
		return true // a fake clientset, which can't be asked
	}
	ctx, cancel := context.WithTimeout(context.Background(), cacheProbeTimeout)
	defer cancel()
	err := rc.Get().AbsPath("/version").Do(ctx).Error()
	ok := err == nil || isAPIStatus(err)
	lc.mu.Lock()
	defer lc.mu.Unlock()
	if ok {
		delete(lc.down, clusterKey(c))
	} else {
		lc.down[clusterKey(c)] = time.Now()
	}
	return ok
}

// Warm starts the informers for gvrs as c, so the first requests for them
// don't wait for a list from the API server.
func (lc *ListCache) Warm(c *Clients, gvrs ...schema.GroupVersionResource) {
	if lc == nil {
		return
	}
	for _, gvr := range gvrs {
		_, _ = lc.entry(c, gvr)
	}
}

// WarmResources are the types the dashboard and the first pages load.
var WarmResources = []schema.GroupVersionResource{
	{Version: "v1", Resource: "pods"},
	{Version: "v1", Resource: "nodes"},
	{Version: "v1", Resource: "namespaces"},
	{Version: "v1", Resource: "events"},
	{Group: "apps", Version: "v1", Resource: "deployments"},
}

// wait blocks until e has its first list, or reports why it can't be used.
func (e *cacheEntry) wait(ctx context.Context) bool {
	select {
	case <-e.synced:
		return true
	default:
	}
	select {
	case <-e.synced:
		return true
	case <-e.failed:
		return false
	case <-e.unreachable:
		return false
	case <-ctx.Done():
		return false
	case <-time.After(cacheSyncTimeout):
		return false
	}
}

// isAPIStatus reports whether err is an answer from the API server (a
// status such as 500 or 429), as against no answer at all.
func isAPIStatus(err error) bool {
	var status apierrors.APIStatus
	return errors.As(err, &status)
}

// List returns the objects of type gvr in namespace ("" for every
// namespace) that match the selectors, sorted by namespace and name, as the
// typed objects the API would return (without managedFields; Secret values
// are empty). ok is false when the cache can't answer: ask the API server.
func (lc *ListCache) List(ctx context.Context, c *Clients, gvr schema.GroupVersionResource, namespace string, labelSel labels.Selector, fieldSel fields.Selector) (objs []runtime.Object, ok bool) {
	if lc == nil || (fieldSel != nil && !fieldSel.Empty() && !fieldsSupported(gvr, fieldSel)) {
		return nil, false
	}
	e, err := lc.entry(c, gvr)
	if err != nil {
		return nil, false
	}
	e.touch()
	if !e.wait(ctx) {
		return nil, false
	}
	return e.list(gvr, namespace, labelSel, fieldSel), true
}

func (e *cacheEntry) list(gvr schema.GroupVersionResource, namespace string, labelSel labels.Selector, fieldSel fields.Selector) []runtime.Object {
	var items []any
	if namespace == "" {
		items = e.informer.GetStore().List()
	} else {
		items, _ = e.informer.GetIndexer().ByIndex(cache.NamespaceIndex, namespace)
	}
	out := make([]runtime.Object, 0, len(items))
	for _, item := range items {
		obj, ok := item.(runtime.Object)
		if !ok || !matches(gvr, obj, labelSel, fieldSel) {
			continue
		}
		out = append(out, obj)
	}
	slices.SortFunc(out, func(a, b runtime.Object) int {
		ma, _ := meta.Accessor(a)
		mb, _ := meta.Accessor(b)
		if c := strings.Compare(ma.GetNamespace(), mb.GetNamespace()); c != 0 {
			return c
		}
		return strings.Compare(ma.GetName(), mb.GetName())
	})
	return out
}

func matches(gvr schema.GroupVersionResource, obj runtime.Object, labelSel labels.Selector, fieldSel fields.Selector) bool {
	m, err := meta.Accessor(obj)
	if err != nil {
		return false
	}
	if labelSel != nil && !labelSel.Empty() && !labelSel.Matches(labels.Set(m.GetLabels())) {
		return false
	}
	if fieldSel != nil && !fieldSel.Empty() && !fieldSel.Matches(fieldSet(obj, m)) {
		return false
	}
	return true
}

// Event types passed to Subscribe callbacks.
const (
	EventAdded    = "ADDED"
	EventModified = "MODIFIED"
	EventDeleted  = "DELETED"
)

// Subscribe calls onEvent for every change to gvr in namespace ("" for all)
// that matches the selectors until ctx ends. It returns the current objects
// first, so a caller can send one snapshot and then the changes. ok is false
// when the cache can't serve the type for c, or can't test a field in
// fieldSel; watch the API server instead.
func (lc *ListCache) Subscribe(ctx context.Context, c *Clients, gvr schema.GroupVersionResource, namespace string, labelSel labels.Selector, fieldSel fields.Selector, onEvent func(eventType string, obj runtime.Object)) (snapshot []runtime.Object, ok bool) {
	if lc == nil || (fieldSel != nil && !fieldSel.Empty() && !fieldsSupported(gvr, fieldSel)) {
		return nil, false
	}
	e, err := lc.entry(c, gvr)
	if err != nil {
		return nil, false
	}
	e.touch()
	if !e.wait(ctx) {
		return nil, false
	}
	deliver := func(eventType string, item any) {
		if d, ok := item.(cache.DeletedFinalStateUnknown); ok {
			item = d.Obj
		}
		obj, ok := item.(runtime.Object)
		if !ok {
			return
		}
		m, err := meta.Accessor(obj)
		if err != nil || (namespace != "" && m.GetNamespace() != namespace) || !matches(gvr, obj, labelSel, fieldSel) {
			return
		}
		onEvent(eventType, obj)
	}
	// Register before taking the snapshot: a change in between arrives as an
	// event as well, which is harmless; one before is in the snapshot.
	reg, err := e.informer.AddEventHandler(cache.ResourceEventHandlerDetailedFuncs{
		AddFunc: func(obj any, initial bool) {
			if !initial {
				deliver(EventAdded, obj)
			}
		},
		UpdateFunc: func(_, obj any) { deliver(EventModified, obj) },
		DeleteFunc: func(obj any) { deliver(EventDeleted, obj) },
	})
	if err != nil {
		return nil, false
	}
	e.subs.Add(1)
	util.SafeGoNamed("list-cache-subscription", func() {
		select {
		case <-ctx.Done():
		case <-e.stop:
		}
		_ = e.informer.RemoveEventHandler(reg)
		e.subs.Add(-1)
		e.touch()
	})
	return e.list(gvr, namespace, labelSel, fieldSel), true
}

// trimForCache drops what lists never need, to save memory: managedFields
// on every object, and the values of Secrets (their keys stay).
func trimForCache(obj any) (any, error) {
	if m, err := meta.Accessor(obj); err == nil {
		m.SetManagedFields(nil)
	}
	if s, ok := obj.(*corev1.Secret); ok {
		for k := range s.Data {
			s.Data[k] = nil
		}
		s.StringData = nil
		RedactSecretAnnotations(s)
	}
	return obj, nil
}

// fieldSet returns the fields a field selector may test for obj: the
// metadata fields every type has, plus the ones the UI and API filter on.
func fieldSet(obj runtime.Object, m metav1.Object) fields.Set {
	set := fields.Set{"metadata.name": m.GetName(), "metadata.namespace": m.GetNamespace()}
	switch o := obj.(type) {
	case *corev1.Pod:
		set["spec.nodeName"] = o.Spec.NodeName
		set["spec.serviceAccountName"] = o.Spec.ServiceAccountName
		set["status.phase"] = string(o.Status.Phase)
		set["status.podIP"] = o.Status.PodIP
	case *corev1.Event:
		set["involvedObject.kind"] = o.InvolvedObject.Kind
		set["involvedObject.name"] = o.InvolvedObject.Name
		set["involvedObject.namespace"] = o.InvolvedObject.Namespace
		set["involvedObject.uid"] = string(o.InvolvedObject.UID)
		set["reason"] = o.Reason
		set["type"] = o.Type
	case *corev1.Secret:
		set["type"] = string(o.Type)
	}
	return set
}

// fieldsSupported reports whether every field sel tests is in fieldSet.
func fieldsSupported(gvr schema.GroupVersionResource, sel fields.Selector) bool {
	known := map[string]bool{"metadata.name": true, "metadata.namespace": true}
	switch gvr.Resource {
	case "pods":
		for _, f := range []string{"spec.nodeName", "spec.serviceAccountName", "status.phase", "status.podIP"} {
			known[f] = true
		}
	case "events":
		for _, f := range []string{"involvedObject.kind", "involvedObject.name", "involvedObject.namespace", "involvedObject.uid", "reason", "type"} {
			known[f] = true
		}
	case "secrets":
		known["type"] = true
	}
	for _, r := range sel.Requirements() {
		if !known[r.Field] {
			return false
		}
	}
	return true
}
