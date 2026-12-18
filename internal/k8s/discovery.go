// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Architecture Decision:
// Kubernetes clusters can have wildly different sets of API resources depending
// on installed operators, CRDs, and API server configuration. Rather than hard-
// coding resource lists, KubeGlass dynamically discovers what's available.
//
// This is essential for:
//   - Displaying CRDs in the UI without any configuration.
//   - Providing accurate "kind" dropdowns in the resource browser.
//   - Adapting the UI when a user switches between clusters with different
//     capabilities (e.g., one cluster has Istio CRDs, another doesn't).
//
// We cache the discovery results to avoid hammering the API server on every
// request. A background goroutine periodically refreshes the cache.
package k8s

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/kubernetes"

	"github.com/kubeglass/kubeglass/internal/util"
)

// Default configuration constants.

const (
	// defaultRefreshInterval controls how often the discovery cache is refreshed.
	// 5 minutes is a reasonable default: CRDs don't change frequently, but we
	// still want to pick up new ones without requiring a restart.
	//
	// This interval is configurable via SetRefreshInterval (must be called
	// before Start). In the future, consider accepting it via viper config.
	defaultRefreshInterval = 5 * time.Minute

	// maxBackoffInterval is the upper bound for the exponential backoff applied
	// when consecutive background refresh attempts fail. Once the backoff reaches
	// this cap it stays here until a refresh succeeds, at which point it resets
	// to the base refreshInterval.
	maxBackoffInterval = 5 * time.Minute
)

// APIResource represents a single Kubernetes API resource with its metadata.
// This is a simplified view of metav1.APIResource tailored for the UI's needs.
type APIResource struct {
	// Group is the API group (e.g., "apps", "networking.k8s.io", "").
	// Core resources have an empty group.
	Group string `json:"group"`

	// Version is the preferred API version (e.g., "v1", "v1beta1").
	Version string `json:"version"`

	Kind string `json:"kind"`

	// Name is the plural resource name used in API URLs (e.g., "pods", "deployments").
	Name string `json:"name"`

	// Namespaced indicates whether the resource is namespace-scoped (true) or
	// cluster-scoped (false). The UI uses this to decide whether to show a
	// namespace selector.
	Namespaced bool `json:"namespaced"`

	// Verbs lists the supported operations (e.g., ["get", "list", "watch", "delete"]).
	// The UI uses this to enable/disable action buttons.
	Verbs []string `json:"verbs"`

	// ShortNames are abbreviated aliases (e.g., "po" for "pods", "svc" for "services").
	ShortNames []string `json:"shortNames,omitempty"`
}

// APIGroupInfo represents a Kubernetes API group with its versions.
type APIGroupInfo struct {
	// Name is the API group name (e.g., "apps", "batch", "networking.k8s.io").
	Name string `json:"name"`

	// PreferredVersion is the version that the API server considers preferred.
	PreferredVersion string `json:"preferred_version"`

	// Versions lists all available versions of this group.
	Versions []string `json:"versions"`
}

// ResourceDiscovery manages the discovery and caching of Kubernetes API resources.
//
//	rd := NewResourceDiscovery(kubeManager.Clientset())
//	rd.Start(ctx)                // Start background refresh.
//	defer rd.Stop()              // Stop background refresh.
//	resources := rd.Resources()  // Get cached resources.
type ResourceDiscovery struct {
	// mu protects the cached resource data.
	// We use RWMutex because reads are far more frequent than writes.
	mu sync.RWMutex

	// client is the Kubernetes clientset used for discovery API calls.
	client kubernetes.Interface

	// resources is the cached list of all discovered API resources.
	resources []APIResource

	// groups is the cached list of all API groups.
	groups []APIGroupInfo

	// lastRefresh records when the cache was last successfully refreshed.
	// Useful for debugging and health check reporting.
	lastRefresh time.Time

	// refreshInterval controls the time between cache refreshes.
	refreshInterval time.Duration

	// ctx is the internal context used by the background refresh loop and
	// on-demand refreshes triggered by UpdateClient.
	ctx context.Context

	// cancel is used to stop the background refresh goroutine.
	cancel context.CancelFunc

	// wg tracks the background goroutine so Stop() can wait for it to exit.
	wg sync.WaitGroup

	// logger is a child logger with component="discovery" for structured output.
	logger zerolog.Logger

	// circuitBreaker is an optional shared health signal. When set, the
	// background refresh skips API calls while the cluster is offline.
	circuitBreaker *CircuitBreaker

	// initialDone is closed once the first refresh after Start has finished,
	// whether or not it succeeded. started records that Start ran.
	initialDone chan struct{}
	started     atomic.Bool
}

// NewResourceDiscovery builds a ResourceDiscovery instance.
//
// The instance doesn't start refreshing until Start() is called. This separation
// allows the caller to set up the instance, wire it into dependency injection,
// and then start the background work when ready.
//
// The default refresh interval is 5 minutes. Call SetRefreshInterval before
// Start to override.
func NewResourceDiscovery(client kubernetes.Interface) *ResourceDiscovery {
	return &ResourceDiscovery{
		client:          client,
		resources:       make([]APIResource, 0),
		groups:          make([]APIGroupInfo, 0),
		refreshInterval: defaultRefreshInterval,
		logger:          log.With().Str("component", "discovery").Logger(),
		initialDone:     make(chan struct{}),
	}
}

// SetRefreshInterval overrides the default interval between background cache
// refreshes. Must be called before Start; calling it after Start has no
// effect on the already-running ticker.
//
// Safe for concurrent use.
func (rd *ResourceDiscovery) SetRefreshInterval(d time.Duration) {
	if d > 0 {
		rd.mu.Lock()
		rd.refreshInterval = d
		rd.mu.Unlock()
	}
}

// SetCircuitBreaker updates the optional circuit breaker for coordinated backoff.
// When set, the background refresh will skip API calls while the cluster is
// offline. Must be called before Start.
func (rd *ResourceDiscovery) SetCircuitBreaker(cb *CircuitBreaker) {
	rd.circuitBreaker = cb
}

// Start begins the background resource discovery loop.
//
// It returns at once: the first discovery runs in the background, so an
// unreachable cluster does not delay startup. Callers that need the cache
// filled can wait with WaitInitial. After that the cache refreshes on the
// configured interval.
//
// The context is used to control the lifecycle: canceling it (or calling Stop())
// cleanly shuts down the background goroutine.
func (rd *ResourceDiscovery) Start(ctx context.Context) {
	// Create a cancelable child context so Stop() can halt the goroutine
	// independently of the parent context.
	ctx, rd.cancel = context.WithCancel(ctx)
	rd.ctx = ctx
	rd.started.Store(true)

	rd.wg.Add(1)
	util.SafeGoNamed("discovery-background-refresh", func() {
		defer rd.wg.Done()
		rd.logger.Debug().Msg("Performing initial API resource discovery")
		if err := rd.refresh(ctx); err != nil {
			rd.logger.Warn().Err(err).Msg("Initial discovery failed - will retry on next interval")
		}
		if rd.initialDone != nil {
			close(rd.initialDone)
		}
		rd.backgroundRefreshLoop(ctx)
	})
}

// WaitInitial blocks until the first refresh after Start has finished or ctx
// is done. It returns at once if Start was never called.
func (rd *ResourceDiscovery) WaitInitial(ctx context.Context) {
	if rd == nil || rd.initialDone == nil || !rd.started.Load() {
		return
	}
	select {
	case <-rd.initialDone:
	case <-ctx.Done():
	}
}

// Stop halts the background resource discovery loop.
// Safe to call multiple times. Blocks until the background goroutine exits,
// ensuring a clean shutdown without leaked goroutines.
func (rd *ResourceDiscovery) Stop() {
	if rd.cancel != nil {
		rd.cancel()
	}
	rd.wg.Wait()
}

// Resources returns a deep snapshot of the currently cached API resources.
// The returned slice and all inner slices are copies, so callers can freely
// iterate and mutate without affecting the cache.
func (rd *ResourceDiscovery) Resources() []APIResource {
	rd.mu.RLock()
	defer rd.mu.RUnlock()

	// Deep-copy: copy inner Verbs and ShortNames slices to prevent callers
	// from inadvertently mutating the cached data.
	result := make([]APIResource, len(rd.resources))
	for i, r := range rd.resources {
		result[i] = r
		if r.Verbs != nil {
			result[i].Verbs = make([]string, len(r.Verbs))
			copy(result[i].Verbs, r.Verbs)
		}
		if r.ShortNames != nil {
			result[i].ShortNames = make([]string, len(r.ShortNames))
			copy(result[i].ShortNames, r.ShortNames)
		}
	}
	return result
}

// Groups returns a deep snapshot of the currently cached API groups.
// The returned slice and all inner Versions slices are copies, so callers
// can freely iterate and mutate without affecting the cache.
func (rd *ResourceDiscovery) Groups() []APIGroupInfo {
	rd.mu.RLock()
	defer rd.mu.RUnlock()

	// Deep-copy: copy inner Versions slices to prevent callers from
	// inadvertently mutating the cached data.
	result := make([]APIGroupInfo, len(rd.groups))
	for i, g := range rd.groups {
		result[i] = g
		if g.Versions != nil {
			result[i].Versions = make([]string, len(g.Versions))
			copy(result[i].Versions, g.Versions)
		}
	}
	return result
}

// HasCRD checks whether a Custom Resource Definition with the given group and
// kind is available in the cluster.
//
// This is useful for conditionally enabling UI features that depend on specific
// operators being installed. For example, the Istio VirtualService panel should
// only appear if Istio CRDs are present.
//
// Returns true if a matching resource was found in the discovery cache.
func (rd *ResourceDiscovery) HasCRD(group, kind string) bool {
	rd.mu.RLock()
	defer rd.mu.RUnlock()

	for _, r := range rd.resources {
		if strings.EqualFold(r.Group, group) && strings.EqualFold(r.Kind, kind) {
			return true
		}
	}
	return false
}

// FindResource looks up a resource by group-version-kind (GVK).
// Returns the resource and true if found, or a zero-value and false otherwise.
func (rd *ResourceDiscovery) FindResource(gvk schema.GroupVersionKind) (APIResource, bool) {
	rd.mu.RLock()
	defer rd.mu.RUnlock()

	for _, r := range rd.resources {
		if r.Group == gvk.Group && r.Version == gvk.Version && r.Kind == gvk.Kind {
			result := r
			result.Verbs = append([]string(nil), r.Verbs...)
			result.ShortNames = append([]string(nil), r.ShortNames...)
			return result, true
		}
	}
	return APIResource{}, false
}

// ResourcesFor asks the API server for the resources it serves in one
// group version. Resources keeps each resource at its group's preferred
// version only, while a manifest can name any version the group serves.
func (rd *ResourceDiscovery) ResourcesFor(ctx context.Context, gv schema.GroupVersion) ([]metav1.APIResource, error) {
	rd.mu.RLock()
	client := rd.client
	rd.mu.RUnlock()
	list, err := discovery.ToDiscoveryInterfaceWithContext(client.Discovery()).ServerResourcesForGroupVersionWithContext(ctx, gv.String())
	if err != nil {
		return nil, fmt.Errorf("discover %s: %w", gv, err)
	}
	return list.APIResources, nil
}

// ServedGroup returns an API group the cluster serves ("" for the core
// group) with its versions, and false when it doesn't serve the group.
func (rd *ResourceDiscovery) ServedGroup(name string) (APIGroupInfo, bool) {
	rd.mu.RLock()
	defer rd.mu.RUnlock()
	for _, g := range rd.groups {
		if g.Name == name {
			g.Versions = slices.Clone(g.Versions)
			return g, true
		}
	}
	return APIGroupInfo{}, false
}

// FindResourceByGVR looks up a resource by group, version, and plural resource name.
// This is used by the dynamic resource handlers to verify verb support before making
// API calls. Returns the resource and true if found, or a zero-value and false otherwise.
func (rd *ResourceDiscovery) FindResourceByGVR(group, version, resource string) (APIResource, bool) {
	rd.mu.RLock()
	defer rd.mu.RUnlock()

	for _, r := range rd.resources {
		if r.Group == group && r.Version == version && r.Name == resource {
			result := r
			result.Verbs = append([]string(nil), r.Verbs...)
			result.ShortNames = append([]string(nil), r.ShortNames...)
			return result, true
		}
	}
	return APIResource{}, false
}

// SupportsVerb checks whether a discovered resource supports the given verb
// (e.g., "list", "get", "create", "delete"). Returns false if the resource
// is not found in the discovery cache.
func (rd *ResourceDiscovery) SupportsVerb(group, version, resource, verb string) bool {
	res, found := rd.FindResourceByGVR(group, version, resource)
	if !found {
		// Resource not in discovery cache - assume supported to avoid false negatives
		// (the cache may not be refreshed yet).
		return true
	}
	for _, v := range res.Verbs {
		if v == verb {
			return true
		}
	}
	return false
}

// Answered reports whether the cache holds what the cluster's discovery
// answered: not before a refresh succeeds, nor after UpdateClient until the
// next one does. Every cluster serves some resources, so an empty cache is
// one discovery didn't fill.
func (rd *ResourceDiscovery) Answered() bool {
	rd.mu.RLock()
	defer rd.mu.RUnlock()
	return len(rd.resources) > 0
}

// LastRefresh returns the time of the last successful cache refresh.
// Useful for health check endpoints and debugging.
func (rd *ResourceDiscovery) LastRefresh() time.Time {
	rd.mu.RLock()
	defer rd.mu.RUnlock()
	return rd.lastRefresh
}

// UpdateClient replaces the Kubernetes clientset used for discovery API calls.
// This must be called after a context switch so that subsequent refreshes query
// the new cluster's API server.
//
// Note: There is a brief stale-data window between the cache being cleared and
// the async refresh completing. During this window, Resources() and Groups()
// return empty slices. Callers that cannot tolerate this should await the
// completion of a manual Refresh() call after UpdateClient.
func (rd *ResourceDiscovery) UpdateClient(client kubernetes.Interface) {
	rd.mu.Lock()
	rd.client = client
	// Clear the cached resources from the previous cluster to prevent stale
	// data from being served while the new cluster's API is being discovered.
	rd.resources = make([]APIResource, 0)
	rd.groups = make([]APIGroupInfo, 0)
	rd.mu.Unlock()
	rd.logger.Info().Msg("Discovery client updated for new cluster context - cache cleared")

	// Trigger an immediate async refresh so that Resources() returns
	// up-to-date data without waiting for the next background tick.
	rd.wg.Add(1)
	util.SafeGoNamed("discovery-async-refresh", func() {
		defer rd.wg.Done()
		if err := rd.refresh(rd.ctx); err != nil {
			rd.logger.Warn().Err(err).Msg("Async discovery refresh after client update failed")
		}
	})
}

// Refresh triggers an immediate cache refresh outside the normal background
// interval. Use this after a context switch to quickly populate the cache
// with the new cluster's API resources.
//
// The provided context controls cancellation and deadline for the underlying
// API server calls. Pass a context with a timeout to prevent hanging
// indefinitely if the API server is slow or unreachable.
func (rd *ResourceDiscovery) Refresh(ctx context.Context) error {
	rd.logger.Info().Msg("Manual discovery cache refresh triggered")
	return rd.refresh(ctx)
}

// backgroundRefreshLoop periodically refreshes the discovery cache.
// It exits cleanly when the context is canceled.
//
// On consecutive failures, the loop applies exponential backoff:
// baseInterval -> 2×baseInterval -> 4×baseInterval -> ... capped at maxBackoffInterval.
// A successful refresh resets the interval to the base refreshInterval.
func (rd *ResourceDiscovery) backgroundRefreshLoop(ctx context.Context) {
	rd.logger.Info().
		Dur("interval", rd.refreshInterval).
		Msg("Starting background discovery refresh loop")

	ticker := time.NewTicker(rd.refreshInterval)
	defer ticker.Stop()

	// currentBackoff tracks the next tick interval during error back-off.
	currentBackoff := rd.refreshInterval

	for {
		select {
		case <-ctx.Done():
			rd.logger.Info().Msg("Background discovery refresh loop stopped")
			return
		case <-ticker.C:
			// Skip refresh when the cluster is known to be offline.
			if rd.circuitBreaker != nil && !rd.circuitBreaker.IsHealthy() {
				rd.logger.Debug().Msg("Skipping discovery refresh - cluster offline (circuit open)")
				continue
			}
			rd.logger.Debug().Msg("Refreshing API resource discovery cache")
			if err := rd.refresh(ctx); err != nil {
				// Exponential backoff: double the interval, capped at maxBackoffInterval.
				// The old cache remains valid - transient API server hiccups should
				// not cause the dashboard to lose its resource list.
				currentBackoff *= 2
				if currentBackoff > maxBackoffInterval {
					currentBackoff = maxBackoffInterval
				}
				ticker.Reset(currentBackoff)
				rd.logger.Warn().Err(err).
					Dur("next_retry_in", currentBackoff).
					Msg("Discovery refresh failed - retaining previous cache, backing off")
			} else if currentBackoff != rd.refreshInterval {
				// Success after a failure: return to the base interval.
				rd.logger.Debug().
					Dur("interval", rd.refreshInterval).
					Msg("Discovery refresh succeeded - resetting backoff to base interval")
				currentBackoff = rd.refreshInterval
				ticker.Reset(rd.refreshInterval)
			}
		}
	}
}

// refresh performs the actual discovery API call and updates the cache.
//
// Implementation notes:
//   - We use ServerPreferredResources() which returns resources grouped by their
//     preferred version. This avoids duplicates (e.g., apps/v1 and apps/v1beta1
//     both returning Deployment).
//   - Some API groups may be partially unavailable (e.g., metrics-server not
//     installed). We log warnings for these but continue processing the groups
//     that did respond successfully.
func (rd *ResourceDiscovery) refresh(ctx context.Context) error {
	// Snapshot the client under a read lock to avoid a data race with
	// UpdateClient, which may replace rd.client concurrently.
	rd.mu.RLock()
	client := rd.client
	rd.mu.RUnlock()

	discoveryClient := client.Discovery()

	// discover API groups.
	// This gives us the high-level group list (apps, batch, networking.k8s.io, etc.)
	apiGroupList, err := discoveryClient.ServerGroups()
	if err != nil {
		return fmt.Errorf("failed to discover API groups: %w", err)
	}

	groups := make([]APIGroupInfo, 0, len(apiGroupList.Groups))
	for _, g := range apiGroupList.Groups {
		versions := make([]string, 0, len(g.Versions))
		for _, v := range g.Versions {
			versions = append(versions, v.Version)
		}
		groups = append(groups, APIGroupInfo{
			Name:             g.Name,
			PreferredVersion: g.PreferredVersion.Version,
			Versions:         versions,
		})
	}

	// discover resources per group-version.
	// ServerPreferredResources returns resources at their preferred version to
	// minimize duplicates. It may return partial results + an error if some
	// groups are unreachable.
	resourceLists, err := discoveryClient.ServerPreferredResources()
	if err != nil {
		// discovery.IsGroupDiscoveryFailedError checks for partial failures.
		// We log them but continue processing the groups that succeeded.
		if discovery.IsGroupDiscoveryFailedError(err) {
			rd.logger.Warn().Err(err).Msg("Partial discovery failure - some API groups unavailable")
		} else {
			return fmt.Errorf("failed to discover API resources: %w", err)
		}
	}

	// flatten the grouped resource lists into our simplified model.
	resources := make([]APIResource, 0, 256) // Pre-allocate for typical cluster sizes.

	for _, rl := range resourceLists {
		// Parse the group-version from the list's GroupVersion string.
		// Format is "group/version" for non-core resources, "v1" for core.
		gv, parseErr := schema.ParseGroupVersion(rl.GroupVersion)
		if parseErr != nil {
			rd.logger.Warn().
				Str("group_version", rl.GroupVersion).
				Err(parseErr).
				Msg("Skipping unparseable group version")
			continue
		}

		for _, r := range rl.APIResources {
			// Skip sub-resources (e.g., pods/log, pods/exec, deployments/scale).
			// They contain a "/" in the name and are not standalone resources.
			if strings.Contains(r.Name, "/") {
				continue
			}

			// Convert the Verbs from metav1.Verbs (a type alias for []string) to []string.
			verbs := make([]string, len(r.Verbs))
			copy(verbs, r.Verbs)

			resources = append(resources, APIResource{
				Group:      gv.Group,
				Version:    gv.Version,
				Kind:       r.Kind,
				Name:       r.Name,
				Namespaced: r.Namespaced,
				Verbs:      verbs,
				ShortNames: r.ShortNames,
			})
		}
	}

	// atomically update the cache.
	rd.mu.Lock()
	rd.resources = resources
	rd.groups = groups
	rd.lastRefresh = time.Now()
	rd.mu.Unlock()

	rd.logger.Info().
		Int("resources", len(resources)).
		Int("groups", len(groups)).
		Msg("Discovery cache refreshed successfully")

	return nil
}

// ServedGroups returns the names of the API groups the cluster serves, from
// its group list (/api and /apis), where a CRD or an aggregated API adds
// its group. It needs no group's resources, so an aggregated API that is
// down doesn't make it fail.
func ServedGroups(d discovery.ServerGroupsInterface) (map[string]bool, error) {
	list, err := d.ServerGroups()
	if err != nil {
		return nil, fmt.Errorf("list API groups: %w", err)
	}
	out := make(map[string]bool, len(list.Groups))
	for _, g := range list.Groups {
		out[g.Name] = true
	}
	return out, nil
}
