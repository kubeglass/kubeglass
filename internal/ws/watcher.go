// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes/scheme"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/problems"
	"github.com/kubeglass/kubeglass/internal/status"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Configuration defaults for resource watching.

const (
	// defaultCoalesceWindow is how long events are collected before they are
	// sent. Events for the same object within the window are merged into one
	// holding its latest state, so a rolling update's burst of pod updates
	// arrives as a few messages without losing the final state.
	defaultCoalesceWindow = 100 * time.Millisecond

	// maxBatchSize is the number of distinct objects that makes a batch go
	// out before the window ends.
	maxBatchSize = 200

	// initialReconnectDelay is the starting backoff for watch reconnection.
	initialReconnectDelay = 1 * time.Second

	// maxWatchReconnectDelay caps the exponential backoff for watch reconnection.
	maxWatchReconnectDelay = 30 * time.Second

	// listPageSize is how many objects each page of a watch's list holds.
	listPageSize = 500

	// maxListPages bounds that list. Past it the watch starts without a
	// snapshot.
	maxListPages = 200
)

// MessageTypeResourceWatchSnapshot carries every object a watch covers.
// Every watch sends one when it starts, unless the browser already has
// those objects (MessageTypeResourceWatchResumed), and a watch that isn't
// served from the list cache sends another when it has to list again (its
// resource version expired). The browser replaces its list with it;
// resource_watch messages follow.
const MessageTypeResourceWatchSnapshot = "resource_watch_snapshot"

// MessageTypeResourceWatchResumed says a watch carries on from the list the
// browser already has (WatchConfig.Since): no snapshot comes, only the
// changes. Its payload is a WatchResumed.
const MessageTypeResourceWatchResumed = "resource_watch_resumed"

// WatchResumed is the payload of a resource_watch_resumed message.
type WatchResumed struct {
	Resource  string `json:"resource"`
	Group     string `json:"group"`
	Version   string `json:"version"`
	Namespace string `json:"namespace"`
}

// WatchSnapshot is the payload of a resource_watch_snapshot message.
type WatchSnapshot struct {
	Resource  string `json:"resource"`
	Group     string `json:"group"`
	Version   string `json:"version"`
	Namespace string `json:"namespace"`
	Items     []any  `json:"items"`
	// Summaries holds each item's status summary, by UID.
	Summaries map[string]status.Summary `json:"summaries"`
}

// WatchEvent - the payload sent over WebSocket for resource changes.

// WatchEvent represents a single Kubernetes resource change event.
// This is serialized as the Payload of a Message with Type "resource_watch".
type WatchEvent struct {
	// EventType is one of: "ADDED", "MODIFIED", "DELETED".
	EventType string `json:"eventType"`

	// Resource identifies the Kubernetes resource type (e.g., "pods", "deployments").
	Resource string `json:"resource"`

	// Group is the API group (empty for core resources like pods, services).
	Group string `json:"group"`

	Version string `json:"version"`

	// Namespace is the resource's namespace (empty for cluster-scoped resources).
	Namespace string `json:"namespace"`

	// Name is the resource's name.
	Name string `json:"name"`

	// ResourceVersion is the Kubernetes resource version of this specific object.
	// The frontend can use this for optimistic concurrency in edit operations.
	ResourceVersion string `json:"resourceVersion"`

	// Object is the full Kubernetes object. A DELETED event carries its
	// last state, so metadata.uid says which object went.
	Object any `json:"object"`

	// Summary is the object's status summary (see internal/status).
	Summary status.Summary `json:"summary"`

	// changesAt is when Summary changes with time alone, for timed; set
	// with Summary for a kind that has timedSummaries.
	changesAt time.Time
}

// WatchConfig - parameters for a resource watch subscription.

// WatchConfig specifies what to watch and how.
type WatchConfig struct {
	// GVR identifies the resource type to watch (Group, Version, Resource).
	GVR schema.GroupVersionResource

	// Namespace limits the watch to a specific namespace. Empty string means
	// watch across all namespaces (cluster-wide).
	Namespace string

	// LabelSelector filters resources by label (e.g., "app=nginx,tier=frontend").
	// Empty string means no label filtering.
	LabelSelector string

	// FieldSelector filters resources by field (e.g., "status.phase=Running").
	// Empty string means no field filtering.
	FieldSelector string

	// CoalesceWindow overrides defaultCoalesceWindow.
	CoalesceWindow time.Duration

	// Since is the list the browser already has, from the list endpoint.
	// When the watch's first snapshot would hold the same objects, or the
	// watch can start at its resource version, the watch sends a
	// resume message instead of the snapshot.
	Since k8s.ListVersion
}

// ResourceWatcher - watches Kubernetes resources and pushes events to WebSocket.

// ResourceWatcher manages one or more Kubernetes resource watches and delivers
// change events to a WebSocket connection.
type ResourceWatcher struct {
	// id uniquely identifies this watcher session.
	id string

	// conn is the WebSocket connection to the browser.
	conn *websocket.Conn

	// hub is referenced for metrics.
	hub *Hub

	// dynamicClient gives unstructured access to any Kubernetes resource.
	// We use the dynamic client (rather than typed clients) so we can watch
	// ANY resource type - including CRDs - without code generation.
	dynamicClient dynamic.Interface

	// configs lists the resource watch configurations for this session.
	configs []WatchConfig

	// cancel terminates all watch goroutines.
	cancel context.CancelFunc

	// wg tracks active goroutines for graceful shutdown.
	wg sync.WaitGroup

	// doneCh is closed when the watcher has fully shut down.
	doneCh chan struct{}

	// closed prevents double-close.
	closed int32

	// writeMu serializes writes to the WebSocket.
	writeMu sync.Mutex

	// eventsSent counts the total events sent to the WebSocket for this session.
	eventsSent int64

	// eventsCoalesced counts events merged into a later event for the same object.
	eventsCoalesced int64

	// eventsBatched counts the number of batch flushes (for metrics/debugging).
	eventsBatched int64

	// cache and clients serve built-in types from shared informers; see WithCache.
	cache   *k8s.ListCache
	clients *k8s.Clients

	// logger is scoped to this watcher instance.
	logger zerolog.Logger

	// circuitBreaker is the health signal of the cluster watched
	// (KubeManager.CircuitBreakerFor), or nil. When set, the watcher pauses
	// reconnection attempts while that cluster is known to be offline
	// instead of hammering the API with futile requests.
	circuitBreaker *k8s.CircuitBreaker
}

// NewResourceWatcher sets up a watcher for the specified
// resources and deliver events over the given WebSocket connection.
func NewResourceWatcher(
	id string,
	conn *websocket.Conn,
	hub *Hub,
	dynamicClient dynamic.Interface,
	configs []WatchConfig,
	cb *k8s.CircuitBreaker,
) *ResourceWatcher {
	return &ResourceWatcher{
		id:             id,
		conn:           conn,
		hub:            hub,
		dynamicClient:  dynamicClient,
		configs:        configs,
		doneCh:         make(chan struct{}),
		circuitBreaker: cb,
		logger: log.With().
			Str("component", "resource-watcher").
			Str("watcher_id", id).
			Logger(),
	}
}

// WithCache serves built-in types from the shared list cache as clients'
// identity: one snapshot, then changes, without a watch of its own on the
// API server. Other types still use the dynamic client.
func (rw *ResourceWatcher) WithCache(cache *k8s.ListCache, clients *k8s.Clients) *ResourceWatcher {
	rw.cache = cache
	rw.clients = clients
	return rw
}

// Start - begins watching resources.

// Start initiates watch streams for all configured resource types.
// Each configuration gets its own goroutine with independent reconnection
// and backoff. A debounce cleanup goroutine runs in the background.
//
// Returns immediately; use Stop() or wait on Done() for shutdown.
func (rw *ResourceWatcher) Start(ctx context.Context) error {
	// Guard against double-start: if the watcher was already started or stopped,
	// a second Start call would overwrite the cancel func and leak goroutines.
	if rw.cancel != nil {
		return fmt.Errorf("watcher %s: Start called on an already-started watcher", rw.id)
	}
	if atomic.LoadInt32(&rw.closed) != 0 {
		return fmt.Errorf("watcher %s: Start called on a stopped watcher", rw.id)
	}

	ctx, rw.cancel = context.WithCancel(ctx)

	rw.logger.Info().
		Int("watches", len(rw.configs)).
		Msg("Starting resource watcher")

	// Start one goroutine per resource type.
	for _, cfg := range rw.configs {
		rw.wg.Add(1)
		util.SafeGoNamed("resource-watcher", func() { rw.watchResource(ctx, cfg) })
	}

	// Completion monitor: detects when all watch goroutines have exited and
	// signals via doneCh by calling
	// Stop(). This ensures callers waiting on Done() are unblocked even
	// if Stop() is not called explicitly.
	util.SafeGoNamed("watcher-completion-monitor", func() {
		rw.wg.Wait()
		rw.Stop()
	})

	return nil
}

// watchResource - watches a single resource type with auto-reconnect.

// watchResource serves one resource type until ctx ends. Built-in types the
// identity may list come from the shared list cache. Anything else is
// listed (every page), sent as a snapshot and then watched from the list's
// resource version, reconnecting with exponential backoff. When that
// version expires (410 Gone) or is newer than the API server has, the
// watcher lists and sends a snapshot again.
func (rw *ResourceWatcher) watchResource(ctx context.Context, cfg WatchConfig) {
	defer rw.wg.Done()

	window := cfg.CoalesceWindow
	if window <= 0 {
		window = defaultCoalesceWindow
	}

	// Built-in types come from the shared informer when the identity may list
	// them cluster-wide and the cache can test the field selector; the rest
	// and custom resources watch directly.
	if rw.watchFromCache(ctx, cfg, window) {
		return
	}

	rw.logger.Info().
		Str("resource", cfg.GVR.Resource).
		Str("group", cfg.GVR.Group).
		Str("namespace", cfg.Namespace).
		Str("label_selector", cfg.LabelSelector).
		Dur("window", window).
		Msg("Starting watch for resource")

	var resource dynamic.ResourceInterface = rw.dynamicClient.Resource(cfg.GVR)
	if cfg.Namespace != "" {
		resource = rw.dynamicClient.Resource(cfg.GVR).Namespace(cfg.Namespace)
	}

	// One env for the watch's life, for the snapshots, the events and the
	// objects to send again when their summary changes with time: its
	// lists of pods are made once for them all.
	env := rw.statusEnv(ctx, cfg)
	timed := newTimedSummaries(cfg, env)

	// resourceVersion is where the next watch starts; "" means list first.
	// The browser's list (Since) can stand in for the first one, except
	// for a kind whose summaries change with time: timed must know the
	// objects the browser has, so it lists all the same, and the list
	// answers "resumed" when it holds the browser's very objects.
	resourceVersion := cfg.Since.ResourceVersion
	if timed != nil {
		resourceVersion = ""
	}
	resuming := resourceVersion != ""
	delay := initialReconnectDelay
	var consecutiveWatchFailures int

	// retry reports err, waits out the backoff and says whether to go on.
	retry := func(err error) bool {
		if ctx.Err() != nil {
			return false
		}
		if isStaleVersion(err) && resourceVersion != "" {
			// The version expired or is unknown here, most often the
			// browser's list's: list again and send a snapshot, at once.
			rw.logger.Debug().Str("resource", cfg.GVR.Resource).Str("resource_version", resourceVersion).Msg("Resource version expired - listing again")
			resourceVersion = ""
			resuming = false
			return true
		}
		consecutiveWatchFailures++
		if level, msg := watchFailureLog(err, consecutiveWatchFailures); msg != "" {
			rw.logger.WithLevel(level).
				Err(err).
				Str("resource", cfg.GVR.Resource).
				Str("namespace", cfg.Namespace).
				Str("resource_version", resourceVersion).
				Int("consecutive_failures", consecutiveWatchFailures).
				Dur("retry_in", delay).
				Msg(msg)
		}
		rw.sendWatchError(cfg, fmt.Sprintf("Watch failed: %v", err))
		// Not allowed: asking again can't change that. The socket closes
		// with the refusal the browser knows (4403), so it stops counting
		// the watch and polls at its normal pace instead.
		if apierrors.IsForbidden(err) {
			rw.refuse(middleware.WSCloseCode(http.StatusForbidden), "forbidden: "+err.Error())
			return false
		}

		// If circuit breaker is open, wait for recovery instead of sleeping.
		if rw.circuitBreaker != nil && !rw.circuitBreaker.IsHealthy() {
			select {
			case <-ctx.Done():
				return false
			case <-rw.circuitBreaker.WaitForRecovery():
				delay = initialReconnectDelay
				consecutiveWatchFailures = 0
				return true
			}
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(util.Jitter(delay)):
		}
		// Exponential backoff with ±25% jitter to prevent thundering herd.
		delay = min(delay*2, maxWatchReconnectDelay)
		return true
	}

	for ctx.Err() == nil {
		// If the circuit breaker reports the cluster is offline, wait for
		// recovery instead of retrying into a dead endpoint.
		if rw.circuitBreaker != nil && !rw.circuitBreaker.IsHealthy() {
			rw.logger.Debug().
				Str("resource", cfg.GVR.Resource).
				Msg("Cluster offline - pausing watch until recovery")
			select {
			case <-ctx.Done():
				return
			case <-rw.circuitBreaker.WaitForRecovery():
				delay = initialReconnectDelay
				consecutiveWatchFailures = 0
				rw.logger.Info().
					Str("resource", cfg.GVR.Resource).
					Msg("Cluster recovered - resuming watch")
			}
		}

		if resourceVersion == "" {
			rv, err := rw.sendListSnapshot(ctx, resource, cfg, env, timed)
			if err != nil {
				if !retry(err) {
					return
				}
				continue
			}
			resourceVersion = rv
			// The browser's list stood in for this list at most.
			cfg.Since = k8s.ListVersion{}
		}

		watcher, err := resource.Watch(ctx, metav1.ListOptions{
			LabelSelector:       cfg.LabelSelector,
			FieldSelector:       cfg.FieldSelector,
			ResourceVersion:     resourceVersion,
			AllowWatchBookmarks: true,
		})
		if err != nil {
			if !retry(err) {
				return
			}
			continue
		}

		// The watch starts where the browser's list ended: it needs no snapshot.
		if resuming {
			resuming = false
			cfg.Since = k8s.ListVersion{}
			rw.sendResumed(cfg)
		}

		// Watch established successfully - reset the backoff.
		if consecutiveWatchFailures > 0 {
			rw.logger.Info().
				Str("resource", cfg.GVR.Resource).
				Int("previous_failures", consecutiveWatchFailures).
				Msg("Watch established after failures")
		}
		delay = initialReconnectDelay
		consecutiveWatchFailures = 0

		resourceVersion = rw.processEvents(ctx, watcher, cfg, window, resourceVersion, env, timed)
		watcher.Stop()

		rw.logger.Debug().
			Str("resource", cfg.GVR.Resource).
			Str("resource_version", resourceVersion).
			Msg("Watch stream ended - re-establishing")
	}
}

// sendListSnapshot lists every page of what cfg covers, sends it as a
// snapshot and returns the list's resource version to watch from. When the
// browser has these very objects (cfg.Since) it sends a resume message
// instead. A list longer than maxListPages pages sends no snapshot, so the
// browser keeps treating the list as not live. The summaries take env, and
// timed gets the objects whose summary changes with time.
func (rw *ResourceWatcher) sendListSnapshot(ctx context.Context, resource dynamic.ResourceInterface, cfg WatchConfig, env status.Env, timed *timedSummaries) (string, error) {
	opts := metav1.ListOptions{LabelSelector: cfg.LabelSelector, FieldSelector: cfg.FieldSelector, Limit: listPageSize}
	var objs []runtime.Object
	var fingerprint k8s.ListFingerprint
	resourceVersion := ""
	for page := 0; ; page++ {
		if page == maxListPages {
			rw.logger.Warn().Str("resource", cfg.GVR.Resource).Int("objects", len(objs)).Msg("Too many objects for a watch snapshot - watching without one")
			return resourceVersion, nil
		}
		list, err := resource.List(ctx, opts)
		if err != nil {
			return "", err
		}
		// Items of a typed list may come without their kind.
		kind := strings.TrimSuffix(list.GetKind(), "List")
		for i := range list.Items {
			u := &list.Items[i]
			if u.GetKind() == "" {
				u.SetKind(kind)
			}
			if u.GetAPIVersion() == "" {
				u.SetAPIVersion(cfg.GVR.GroupVersion().String())
			}
			trimForBrowser(u)
			objs = append(objs, u)
			fingerprint.Add(string(u.GetUID()), u.GetResourceVersion())
		}
		resourceVersion = list.GetResourceVersion()
		if opts.Continue = list.GetContinue(); opts.Continue == "" {
			break
		}
	}
	prefetchPods(env, objs)
	noteAll(timed, cfg, objs)
	if cfg.Since.Fingerprint != "" && fingerprint.Sum() == cfg.Since.Fingerprint {
		rw.sendResumed(cfg)
		rw.sendWatchEventBatch(timed.turnedLately(cfg, objs, time.Now()))
		return resourceVersion, nil
	}
	rw.sendMessage(MessageTypeResourceWatchSnapshot, snapshotOf(cfg, objs, env))
	return resourceVersion, nil
}

// noteAll gives timed the objects of a snapshot (or of the list the
// browser has), as events would carry them, in place of those it held: a
// list again after the watch expired holds no object deleted meanwhile.
func noteAll(timed *timedSummaries, cfg WatchConfig, objs []runtime.Object) {
	if timed == nil {
		return
	}
	timed.clear()
	now := time.Now()
	for _, obj := range objs {
		m, err := meta.Accessor(obj)
		if err != nil {
			continue
		}
		timed.note(WatchEvent{
			EventType: string(watch.Added), Resource: cfg.GVR.Resource, Group: cfg.GVR.Group, Version: cfg.GVR.Version,
			Namespace: m.GetNamespace(), Name: m.GetName(), ResourceVersion: m.GetResourceVersion(), Object: withKind(obj),
			Summary: status.OfIn(obj, now, timed.env), changesAt: timed.changesAt(obj, now),
		})
	}
}

// trimForBrowser drops what the list endpoint leaves out as well:
// managedFields on every object, and the values of Secrets
// (k8s.EmptySecretValues).
func trimForBrowser(u *unstructured.Unstructured) {
	u.SetManagedFields(nil)
	if u.GetKind() == "Secret" && u.GetAPIVersion() == "v1" {
		k8s.EmptySecretValues(u.Object)
	}
}

// sendResumed tells the browser that the watch carries on from its list.
func (rw *ResourceWatcher) sendResumed(cfg WatchConfig) {
	rw.sendMessage(MessageTypeResourceWatchResumed, WatchResumed{
		Resource: cfg.GVR.Resource, Group: cfg.GVR.Group, Version: cfg.GVR.Version, Namespace: cfg.Namespace,
	})
}

// watchFailureLog is how the n-th failure in a row to list or watch, err,
// is logged: a refusal (the identity may not watch it, as a token limited
// to some namespaces may not watch them all) once at info, other failures
// the first three times as errors, and nothing ("") after that.
func watchFailureLog(err error, n int) (zerolog.Level, string) {
	switch {
	case apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err):
		if n == 1 {
			return zerolog.InfoLevel, "Not allowed to watch this resource"
		}
	case n <= 3:
		return zerolog.ErrorLevel, "Failed to establish watch - retrying"
	}
	return zerolog.NoLevel, ""
}

// isStaleVersion reports whether err says a watch can't start at its
// resource version: it has expired (410 Gone), or the API server has none
// that recent (504, "Too large resource version"), as when the version is
// from before the cluster's store was replaced or from an API server that
// is ahead of this one. Either way the watcher lists again.
func isStaleVersion(err error) bool {
	if apierrors.IsGone(err) || apierrors.IsResourceExpired(err) {
		return true
	}
	// API servers before 1.18.6 said so only in the message.
	return apierrors.HasStatusCause(err, metav1.CauseTypeResourceVersionTooLarge) ||
		(apierrors.IsTimeout(err) && strings.Contains(err.Error(), "Too large resource version"))
}

// processEvents - reads and dispatches watch events.

// processEvents reads events from a watch that started at resourceVersion
// and sends them to the WebSocket in coalesced batches, summed up in env,
// with those timed says are due. It returns the last resource version
// seen, for the next watch, or "" when that version has expired and the
// watcher must list again.
func (rw *ResourceWatcher) processEvents(
	ctx context.Context,
	watcher watch.Interface,
	cfg WatchConfig,
	window time.Duration,
	resourceVersion string,
	env status.Env,
	timed *timedSummaries,
) string {
	events := make(chan WatchEvent)
	done := make(chan struct{})
	util.SafeGoNamed("watch-event-sender", func() {
		defer close(done)
		rw.sendCoalesced(ctx, events, window, timed)
	})
	defer func() {
		close(events)
		<-done
	}()

	for {
		select {
		case <-ctx.Done():
			return resourceVersion
		case event, ok := <-watcher.ResultChan():
			if !ok {
				rw.logger.Debug().Str("resource", cfg.GVR.Resource).Msg("Watch channel closed")
				return resourceVersion
			}
			if event.Type == watch.Error {
				// The server ends the watch after an error event.
				err := apierrors.FromObject(event.Object)
				if isStaleVersion(err) {
					rw.logger.Info().Str("resource", cfg.GVR.Resource).Err(err).Msg("Resource version expired or unknown - listing again")
					return ""
				}
				rw.logger.Debug().Err(err).Str("resource", cfg.GVR.Resource).Msg("Watch error event")
				continue
			}
			obj, ok := event.Object.(*unstructured.Unstructured)
			if !ok {
				continue
			}
			if rv := obj.GetResourceVersion(); rv != "" {
				resourceVersion = rv
			}
			if event.Type == watch.Bookmark {
				continue
			}
			trimForBrowser(obj)
			now := time.Now()
			select {
			case events <- WatchEvent{
				EventType: string(event.Type), Resource: cfg.GVR.Resource, Group: cfg.GVR.Group, Version: cfg.GVR.Version,
				Namespace: obj.GetNamespace(), Name: obj.GetName(), ResourceVersion: obj.GetResourceVersion(), Object: obj,
				Summary: status.OfIn(obj, now, env), changesAt: timed.changesAt(obj, now),
			}:
			case <-ctx.Done():
				return resourceVersion
			}
		}
	}
}

// statusEnv is what the summaries of cfg's objects need besides the
// objects: for claims, how the cluster's storage classes bind, from the
// shared cache; for Deployments, their pods that aren't ready, as the
// lists read them (lister).
func (rw *ResourceWatcher) statusEnv(ctx context.Context, cfg WatchConfig) status.Env {
	switch {
	case cfg.GVR.Group == "" && cfg.GVR.Resource == "persistentvolumeclaims":
		if rw.cache == nil || rw.clients == nil {
			return status.Env{}
		}
		return status.Env{WaitsForConsumer: rw.cache.WaitsForConsumer(ctx, rw.clients)}
	case isDeployments(cfg.GVR):
		return status.Env{NotReadyPods: problems.NotReadyPods(ctx, rw.lister())}
	}
	return status.Env{}
}

// isDeployments reports whether gvr is apps/v1 deployments.
func isDeployments(gvr schema.GroupVersionResource) bool {
	return gvr.Group == "apps" && gvr.Resource == "deployments"
}

// errNoDynamicClient is lister's answer for what the cache can't serve
// when the watcher has no client of its own.
var errNoDynamicClient = errors.New("no dynamic client")

// lister lists for the summaries as rw's identity: from the shared cache
// when it can serve the type, and from the API server otherwise, one
// namespace at a time, as a user who may list some namespaces only can.
func (rw *ResourceWatcher) lister() problems.Lister {
	return func(ctx context.Context, gvr schema.GroupVersionResource, namespace string) ([]runtime.Object, error) {
		if rw.cache != nil && rw.clients != nil && k8s.IsCached(gvr) {
			if objs, ok := rw.cache.List(ctx, rw.clients, gvr, namespace, nil, nil); ok {
				return objs, nil
			}
		}
		if rw.dynamicClient == nil {
			return nil, errNoDynamicClient
		}
		var resource dynamic.ResourceInterface = rw.dynamicClient.Resource(gvr)
		if namespace != "" {
			resource = rw.dynamicClient.Resource(gvr).Namespace(namespace)
		}
		var out []runtime.Object
		opts := metav1.ListOptions{Limit: listPageSize}
		for range maxListPages {
			list, err := resource.List(ctx, opts)
			if err != nil {
				return nil, err
			}
			for i := range list.Items {
				out = append(out, &list.Items[i])
			}
			if opts.Continue = list.GetContinue(); opts.Continue == "" {
				break
			}
		}
		return out, nil
	}
}

// snapshotOf is the snapshot message of objs, with each one's summary.
func snapshotOf(cfg WatchConfig, objs []runtime.Object, env status.Env) WatchSnapshot {
	items := make([]any, len(objs))
	summaries := make(map[string]status.Summary, len(objs))
	now := time.Now()
	for i, obj := range objs {
		items[i] = obj
		if m, err := meta.Accessor(obj); err == nil {
			summaries[string(m.GetUID())] = status.OfIn(obj, now, env)
		}
	}
	return WatchSnapshot{
		Resource: cfg.GVR.Resource, Group: cfg.GVR.Group, Version: cfg.GVR.Version, Namespace: cfg.Namespace, Items: items, Summaries: summaries,
	}
}

// watchFromCache serves cfg from the shared list cache: a snapshot (or,
// when the browser has those very objects, a resume message), then changes,
// until ctx ends. It returns false when the cache can't serve it.
func (rw *ResourceWatcher) watchFromCache(ctx context.Context, cfg WatchConfig, window time.Duration) bool {
	if rw.cache == nil || rw.clients == nil || !k8s.IsCached(cfg.GVR) {
		return false
	}
	sel, err := labels.Parse(cfg.LabelSelector)
	if err != nil {
		return false
	}
	fieldSel, err := fields.ParseSelector(cfg.FieldSelector)
	if err != nil {
		return false
	}
	subCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	events := make(chan WatchEvent, 256)
	env := rw.statusEnv(ctx, cfg)
	timed := newTimedSummaries(cfg, env)
	snapshot, ok := rw.cache.Subscribe(subCtx, rw.clients, cfg.GVR, cfg.Namespace, sel, fieldSel, func(eventType string, obj runtime.Object) {
		m, err := meta.Accessor(obj)
		if err != nil {
			return
		}
		now := time.Now()
		evt := WatchEvent{
			EventType: eventType, Resource: cfg.GVR.Resource, Group: cfg.GVR.Group, Version: cfg.GVR.Version,
			Namespace: m.GetNamespace(), Name: m.GetName(), ResourceVersion: m.GetResourceVersion(), Object: withKind(obj),
			Summary: status.OfIn(obj, now, env), changesAt: timed.changesAt(obj, now),
		}
		select {
		case events <- evt:
		case <-subCtx.Done():
		}
	})
	if !ok {
		return false
	}
	prefetchPods(env, snapshot)
	noteAll(timed, cfg, snapshot)
	if cfg.Since.Fingerprint != "" && fingerprintOf(snapshot) == cfg.Since.Fingerprint {
		rw.sendResumed(cfg)
		rw.sendWatchEventBatch(timed.turnedLately(cfg, snapshot, time.Now()))
	} else {
		for i := range snapshot {
			snapshot[i] = withKind(snapshot[i])
		}
		rw.sendMessage(MessageTypeResourceWatchSnapshot, snapshotOf(cfg, snapshot, env))
	}
	rw.logger.Debug().Str("resource", cfg.GVR.Resource).Int("objects", len(snapshot)).Msg("Watch served from the list cache")
	rw.sendCoalesced(subCtx, events, window, timed)
	return true
}

// fingerprintOf is the list fingerprint of objs.
func fingerprintOf(objs []runtime.Object) string {
	var f k8s.ListFingerprint
	for _, obj := range objs {
		if m, err := meta.Accessor(obj); err == nil {
			f.Add(string(m.GetUID()), m.GetResourceVersion())
		}
	}
	return f.Sum()
}

// withKind returns obj with its apiVersion and kind set. The list cache's
// objects come without them and are shared, so those get a copy.
func withKind(obj runtime.Object) runtime.Object {
	if !obj.GetObjectKind().GroupVersionKind().Empty() {
		return obj
	}
	kinds, _, err := scheme.Scheme.ObjectKinds(obj)
	if err != nil || len(kinds) == 0 {
		return obj
	}
	cp := obj.DeepCopyObject()
	cp.GetObjectKind().SetGroupVersionKind(kinds[0])
	return cp
}

// sendCoalesced sends events in batches every window. Events for the same
// object within a window become one event with its latest state. It adds
// the objects timed says are due, summed up again: that is done on a
// goroutine of its own (timedSummaries.rechecks), as it may list pods from
// the API server, and the batches go on meanwhile.
func (rw *ResourceWatcher) sendCoalesced(ctx context.Context, events <-chan WatchEvent, window time.Duration, timed *timedSummaries) {
	if window <= 0 {
		window = defaultCoalesceWindow
	}
	recheckCtx, stopRechecks := context.WithCancel(ctx)
	defer stopRechecks()
	rechecked := timed.rechecks(recheckCtx, window)
	var batch coalescer
	tick := time.NewTicker(window)
	defer tick.Stop()
	flush := func() {
		out := batch.drain()
		if len(out) == 0 {
			return
		}
		atomic.AddInt64(&rw.eventsSent, int64(len(out)))
		rw.sendWatchEventBatch(out)
	}
	defer flush()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			flush()
		case found := <-rechecked:
			for _, r := range found {
				if evt, ok := timed.apply(r); ok {
					batch.add(evt)
				}
			}
		case evt, ok := <-events:
			if !ok {
				return
			}
			timed.note(evt)
			if batch.add(evt) {
				atomic.AddInt64(&rw.eventsCoalesced, 1)
			}
			if batch.len() >= maxBatchSize {
				flush()
			}
		}
	}
}

// coalescer merges watch events per object. The browser treats ADDED and
// MODIFIED alike (insert or replace), so only deletes need care.
type coalescer struct {
	order   []string
	pending map[string]WatchEvent
}

// add records evt and reports whether it merged with an earlier event.
func (c *coalescer) add(evt WatchEvent) bool {
	if c.pending == nil {
		c.pending = map[string]WatchEvent{}
	}
	key := eventKey(evt)
	prev, ok := c.pending[key]
	if !ok {
		c.pending[key] = evt
		c.order = append(c.order, key)
		return false
	}
	switch {
	case prev.EventType == string(watch.Added) && evt.EventType == string(watch.Deleted):
		delete(c.pending, key) // never seen by the browser
	case prev.EventType == string(watch.Added):
		evt.EventType = prev.EventType
		c.pending[key] = evt
	case prev.EventType == string(watch.Deleted):
		evt.EventType = string(watch.Modified) // recreated: replace
		c.pending[key] = evt
	default:
		c.pending[key] = evt
	}
	return true
}

func (c *coalescer) len() int { return len(c.pending) }

// drain returns the merged events in first-seen order and resets.
func (c *coalescer) drain() []WatchEvent {
	out := make([]WatchEvent, 0, len(c.pending))
	for _, key := range c.order {
		if evt, ok := c.pending[key]; ok {
			out = append(out, evt)
		}
	}
	c.order = c.order[:0]
	clear(c.pending)
	return out
}

// sendMessage writes one message of the given type to the WebSocket.
func (rw *ResourceWatcher) sendMessage(msgType string, v any) {
	payload, err := json.Marshal(v)
	if err != nil {
		rw.logger.Error().Err(err).Str("type", msgType).Msg("Failed to marshal watch message")
		return
	}
	data, err := json.Marshal(Message{
		Type: msgType, SessionID: rw.id, Channel: "watch:" + rw.id, Payload: payload, Timestamp: time.Now(),
	})
	if err != nil {
		return
	}
	rw.writeMu.Lock()
	err = rw.conn.WriteMessage(websocket.TextMessage, data)
	rw.writeMu.Unlock()
	if err != nil {
		rw.logger.Debug().Err(err).Str("type", msgType).Msg("Failed to send watch message")
	}
}

// sendWatchEvent - delivers a watch event to the WebSocket.

// sendWatchEvent marshals a WatchEvent and sends it over the WebSocket.
// Writes are serialized by writeMu. If the write fails (broken connection),
// the error is logged but doesn't stop the watcher - the reconnect loop or
// context cancellation handles cleanup.
func (rw *ResourceWatcher) sendWatchEvent(evt WatchEvent) {
	payload, err := json.Marshal(evt)
	if err != nil {
		rw.logger.Error().Err(err).Msg("Failed to marshal watch event")
		return
	}

	msg := Message{
		Type:      MessageTypeResourceWatch,
		SessionID: rw.id,
		Channel:   "watch:" + rw.id,
		Payload:   payload,
		Timestamp: time.Now(),
	}

	data, err := json.Marshal(msg)
	if err != nil {
		rw.logger.Error().Err(err).Msg("Failed to marshal watch message envelope")
		return
	}

	rw.writeMu.Lock()
	err = rw.conn.WriteMessage(websocket.TextMessage, data)
	rw.writeMu.Unlock()

	if err != nil {
		rw.logger.Debug().Err(err).Msg("Failed to send watch event to WebSocket")
	}
}

// sendWatchEventBatch sends multiple watch events in a single WebSocket frame
// using the "resource_watch_batch" message type. This reduces frame overhead,
// browser JSON.parse calls, and React re-render count during burst activity.
func (rw *ResourceWatcher) sendWatchEventBatch(events []WatchEvent) {
	if len(events) == 0 {
		return
	}

	// A single event goes as a plain resource_watch message.
	if len(events) == 1 {
		rw.sendWatchEvent(events[0])
		return
	}

	payload, err := json.Marshal(events)
	if err != nil {
		rw.logger.Error().Err(err).Msg("Failed to marshal watch event batch")
		return
	}

	msg := Message{
		Type:      "resource_watch_batch",
		SessionID: rw.id,
		Channel:   "watch:" + rw.id,
		Payload:   payload,
		Timestamp: time.Now(),
	}

	data, err := json.Marshal(msg)
	if err != nil {
		rw.logger.Error().Err(err).Msg("Failed to marshal watch batch message envelope")
		return
	}

	rw.writeMu.Lock()
	err = rw.conn.WriteMessage(websocket.TextMessage, data)
	rw.writeMu.Unlock()

	if err != nil {
		rw.logger.Debug().Err(err).Msg("Failed to send watch event batch to WebSocket")
	}

	atomic.AddInt64(&rw.eventsBatched, 1)
}

// sendWatchError sends an error message about a specific watch to the client.
// Used to notify the frontend when a watch stream fails (so it can show an
// error indicator or trigger a manual retry).
func (rw *ResourceWatcher) sendWatchError(cfg WatchConfig, errMsg string) {
	errorPayload := map[string]string{
		"resource":  cfg.GVR.Resource,
		"group":     cfg.GVR.Group,
		"namespace": cfg.Namespace,
		"error":     errMsg,
	}
	payload, _ := json.Marshal(errorPayload)

	msg := Message{
		Type:      MessageTypeError,
		SessionID: rw.id,
		Channel:   "watch:" + rw.id,
		Payload:   payload,
		Timestamp: time.Now(),
	}

	data, err := json.Marshal(msg)
	if err != nil {
		rw.logger.Error().Err(err).Msg("Failed to marshal watch error message envelope")
		return
	}

	rw.writeMu.Lock()
	writeErr := rw.conn.WriteMessage(websocket.TextMessage, data)
	rw.writeMu.Unlock()

	if writeErr != nil {
		rw.logger.Debug().Err(writeErr).Msg("Failed to send watch error to WebSocket")
	}
}

// refuse closes the socket with code and reason. The browser reads them in
// its close event. A watcher has one watch (HandleWatch), so a refusal of
// it is a refusal of the socket.
func (rw *ResourceWatcher) refuse(code int, reason string) {
	for len(reason) > maxCloseReason {
		// Whole characters only: a reason must be valid UTF-8.
		_, size := utf8.DecodeLastRuneInString(reason)
		reason = reason[:len(reason)-size]
	}
	rw.writeMu.Lock()
	defer rw.writeMu.Unlock()
	if err := rw.conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(writeWaitTimeout)); err != nil {
		rw.logger.Debug().Err(err).Msg("Failed to close a refused watch")
	}
}

// Stop - graceful shutdown.

// Stop terminates all watch goroutines and waits for them to exit.
// Idempotent - safe to call multiple times.
func (rw *ResourceWatcher) Stop() {
	if !atomic.CompareAndSwapInt32(&rw.closed, 0, 1) {
		return
	}

	rw.logger.Info().
		Int64("events_sent", atomic.LoadInt64(&rw.eventsSent)).
		Int64("events_coalesced", atomic.LoadInt64(&rw.eventsCoalesced)).
		Int64("batches_flushed", atomic.LoadInt64(&rw.eventsBatched)).
		Msg("Stopping resource watcher")

	if rw.cancel != nil {
		rw.cancel()
	}

	rw.wg.Wait()
	close(rw.doneCh)

	rw.logger.Info().Msg("Resource watcher stopped")
}

// Done returns a channel that is closed when the watcher has fully exited.
func (rw *ResourceWatcher) Done() <-chan struct{} {
	return rw.doneCh
}
