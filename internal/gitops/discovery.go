// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package gitops

// Finds the GitOps controllers installed in a cluster from the API groups it
// serves:
//   - argoproj.io: Argo CD
//   - kustomize.toolkit.fluxcd.io, helm.toolkit.fluxcd.io and
//     source.toolkit.fluxcd.io: Flux CD
//
// Multi-instance support:
//   - Every namespace is searched for Argo CD and Flux controllers, not just
//     the usual ones, and each installation gets its own Provider.
//   - A topology graph shows which controller manages which (hub and spoke,
//     app of apps, cascading controllers).
//   - Managed clusters are collected from application destinations and Argo
//     CD cluster secrets.
//
// Results are cached for a configurable time so a page load doesn't hit the
// API server each time. The Manager answers queries by asking every provider
// it found, and is safe for concurrent use.

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// Configuration

const (
	// defaultDiscoveryCacheTTL is how long discovery results are cached.
	defaultDiscoveryCacheTTL = 2 * time.Minute
)

// Manager - coordinates multiple GitOps providers.

// Manager discovers installed GitOps controllers and exposes a unified
// query interface over all detected providers.
type Manager struct {
	mu            sync.RWMutex
	providers     []Provider
	lastDiscovery time.Time
	cacheTTL      time.Duration

	dynamicClient dynamic.Interface
	clientset     kubernetes.Interface
	logger        zerolog.Logger
}

// NewManager prepares a GitOps Manager.
func NewManager(dc dynamic.Interface, cs kubernetes.Interface) *Manager {
	return &Manager{
		dynamicClient: dc,
		clientset:     cs,
		cacheTTL:      defaultDiscoveryCacheTTL,
		logger:        log.With().Str("component", "gitops-manager").Logger(),
	}
}

// Discover probes the cluster for installed GitOps controllers and registers
// providers for each one found. Results are cached for cacheTTL.
//
// Multi-instance: scans ALL namespaces for ArgoCD / Flux controller
// deployments and creates a separate Provider per installation.
//
// This is safe to call from multiple goroutines - only one discovery runs
// at a time, and subsequent calls within the TTL return cached results.
func (m *Manager) Discover(ctx context.Context) ([]ProviderInfo, error) {
	m.mu.RLock()
	if time.Since(m.lastDiscovery) < m.cacheTTL && len(m.providers) > 0 {
		info := m.providerInfoLocked(ctx)
		m.mu.RUnlock()
		return info, nil
	}
	m.mu.RUnlock()

	m.mu.Lock()
	defer m.mu.Unlock()

	// Double-check after acquiring write lock.
	if time.Since(m.lastDiscovery) < m.cacheTTL && len(m.providers) > 0 {
		return m.providerInfoLocked(ctx), nil
	}

	m.logger.Info().Msg("Discovering installed GitOps controllers (multi-instance scan)")

	var providers []Provider

	// Probe Argo CD: check if argoproj.io API group exists.
	if m.hasAPIGroup("argoproj.io") {
		argoInstances := m.detectAllArgoInstances(ctx)
		if len(argoInstances) == 0 {
			// Fallback: CRDs exist but no controller found - create a default instance.
			argoInstances = []string{"argocd"}
		}
		for _, ns := range argoInstances {
			provider := NewArgoCDProvider(m.dynamicClient, m.clientset, ns)
			if len(argoInstances) > 1 {
				provider.appNamespaces = m.argoAppNamespaces(ctx, provider)
			}
			providers = append(providers, provider)
			m.logger.Info().Str("namespace", ns).Str("instanceId", provider.InstanceID()).Msg("Detected Argo CD instance")
		}
	}

	// Probe Flux: check if any toolkit.fluxcd.io API group exists.
	fluxGroups := []string{
		"kustomize.toolkit.fluxcd.io",
		"helm.toolkit.fluxcd.io",
		"source.toolkit.fluxcd.io",
	}
	hasFlux := false
	for _, g := range fluxGroups {
		if m.hasAPIGroup(g) {
			hasFlux = true
			break
		}
	}
	if hasFlux {
		fluxInstances := m.detectAllFluxInstances(ctx)
		if len(fluxInstances) == 0 {
			fluxInstances = []string{"flux-system"}
		}
		for _, ns := range fluxInstances {
			provider := NewFluxProvider(m.dynamicClient, m.clientset, ns)
			providers = append(providers, provider)
			m.logger.Info().Str("namespace", ns).Str("instanceId", provider.InstanceID()).Msg("Detected Flux CD instance")
		}
	}

	m.providers = providers
	m.lastDiscovery = time.Now()

	if len(providers) == 0 {
		m.logger.Info().Msg("No GitOps controllers detected on this cluster")
		return nil, nil
	}

	return m.providerInfoLocked(ctx), nil
}

// Providers returns the currently detected providers.
func (m *Manager) Providers() []Provider {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.providers
}

// GetProvider returns a specific provider by kind, or nil if not detected.
// If multiple instances exist for the given kind, returns the first one.
// Use GetProviderByInstance for precise lookup.
func (m *Manager) GetProvider(kind ProviderKind) Provider {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, p := range m.providers {
		if p.Kind() == kind {
			return p
		}
	}
	return nil
}

// GetProviderByInstance fetches the provider matching the given instanceID,
// or nil if not found.
func (m *Manager) GetProviderByInstance(instanceID string) Provider {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, p := range m.providers {
		if p.InstanceID() == instanceID {
			return p
		}
	}
	return nil
}

// ListAllApplications returns applications from all detected providers,
// each once, under the installation that manages it, and the errors of
// the installations whose list failed, in all or in part.
func (m *Manager) ListAllApplications(ctx context.Context) ([]Application, []InstanceError) {
	m.mu.RLock()
	providers := m.providers
	m.mu.RUnlock()

	lists := listApps(ctx, providers)
	failed := failures(m.logger, lists, "applications")
	allApps := managed(lists, appNamespace)

	// Sort by name for consistent ordering.
	sort.Slice(allApps, func(i, j int) bool {
		if allApps[i].Namespace != allApps[j].Namespace {
			return allApps[i].Namespace < allApps[j].Namespace
		}
		return allApps[i].Name < allApps[j].Name
	})

	// Second pass: detect app-of-apps parent references.
	m.resolveAppOfAppsHierarchy(allApps)

	return allApps, failed
}

// ListAllSources returns sources from all detected providers, and the
// errors of those whose list failed, as ListAllApplications does.
func (m *Manager) ListAllSources(ctx context.Context) ([]Source, []InstanceError) {
	m.mu.RLock()
	providers := m.providers
	m.mu.RUnlock()

	lists := make([]listed[Source], 0, len(providers))
	for _, p := range providers {
		sources, err := p.ListSources(ctx)
		lists = append(lists, listed[Source]{p: p, items: sources, err: err})
	}

	return managed(lists, func(s Source) string { return s.Namespace }), failures(m.logger, lists, "sources")
}

// failures logs and returns the errors of the lists that failed, in all or
// in part; what names what they list.
func failures[T any](logger zerolog.Logger, lists []listed[T], what string) []InstanceError {
	var failed []InstanceError
	for _, l := range lists {
		if l.err == nil {
			continue
		}
		logger.Warn().Err(l.err).Str("provider", string(l.p.Kind())).Str("instance", l.p.InstanceID()).Msg("Failed to list " + what + " from provider")
		failure := InstanceError{InstanceID: l.p.InstanceID(), Provider: l.p.Kind(), Err: l.err}
		var partial *PartialError
		if errors.As(l.err, &partial) {
			failure.Err, failure.Partial = partial.Err, true
		}
		failed = append(failed, failure)
	}
	return failed
}

// listed is one provider's answer to a list: what it listed, and why it
// failed for all or part of it.
type listed[T any] struct {
	p     Provider
	items []T
	err   error
}

// listApps asks every provider for its applications.
func listApps(ctx context.Context, providers []Provider) []listed[Application] {
	lists := make([]listed[Application], 0, len(providers))
	for _, p := range providers {
		apps, err := p.ListApplications(ctx)
		lists = append(lists, listed[Application]{p: p, items: apps, err: err})
	}
	return lists
}

// eachManaged calls fn with each item listed, from the installation that
// manages it, and that installation's provider. Every installation lists
// the whole cluster, so where two Argo CD or two Flux installations run,
// each lists the other's objects too. An installation that listed nothing
// and failed doesn't take another's objects. The installation that manages
// a namespace is picked once: a regular expression in Argo CD's
// application.namespaces may take long to match.
func eachManaged[T any](lists []listed[T], namespace func(T) string, fn func(Provider, T)) {
	installs := map[ProviderKind][]Provider{}
	for _, l := range lists {
		if l.err == nil || len(l.items) > 0 {
			installs[l.p.Kind()] = append(installs[l.p.Kind()], l.p)
		}
	}
	managers := map[kindNamespace]Provider{}
	for _, l := range lists {
		ofKind := installs[l.p.Kind()]
		for _, item := range l.items {
			if len(ofKind) == 1 {
				fn(l.p, item)
				continue
			}
			at := kindNamespace{l.p.Kind(), namespace(item)}
			manager, ok := managers[at]
			if !ok {
				manager = managing(ofKind, at.namespace)
				managers[at] = manager
			}
			if manager == l.p {
				fn(l.p, item)
			}
		}
	}
}

// kindNamespace is a namespace, for the installations of one kind.
type kindNamespace struct {
	kind      ProviderKind
	namespace string
}

// managed is the items eachManaged visits.
func managed[T any](lists []listed[T], namespace func(T) string) []T {
	var out []T
	eachManaged(lists, namespace, func(_ Provider, item T) { out = append(out, item) })
	return out
}

func appNamespace(a Application) string { return a.Namespace }

// managing picks, of installs (installations of one kind), the one that
// manages an object in namespace: the installation in that namespace, else
// an Argo CD one whose application.namespaces allow it, else the first.
func managing(installs []Provider, namespace string) Provider {
	for _, p := range installs {
		if instanceNamespace(p) == namespace {
			return p
		}
	}
	for _, p := range installs {
		if a, ok := p.(*ArgoCDProvider); ok && a.managesAppsIn(namespace) {
			return p
		}
	}
	return installs[0]
}

// instanceNamespace is the namespace p's installation runs in, from its
// InstanceID ("{kind}/{namespace}").
func instanceNamespace(p Provider) string {
	return strings.TrimPrefix(p.InstanceID(), string(p.Kind())+"/")
}

// argoAppNamespaces reads the namespaces besides its own where the Argo CD
// installation provider manages Applications: application.namespaces in
// its argocd-cmd-params-cm. None when it can't be read.
func (m *Manager) argoAppNamespaces(ctx context.Context, provider *ArgoCDProvider) []appNamespacePattern {
	cm, err := m.clientset.CoreV1().ConfigMaps(provider.namespace).Get(ctx, "argocd-cmd-params-cm", metav1.GetOptions{})
	if err != nil {
		m.logger.Debug().Err(err).Str("namespace", provider.namespace).Msg("Couldn't read Argo CD's application.namespaces")
		return nil
	}
	var patterns []appNamespacePattern
	for _, ns := range strings.Split(cm.Data["application.namespaces"], ",") {
		if ns = strings.TrimSpace(ns); ns != "" {
			patterns = append(patterns, compileAppNamespace(m.logger, provider.InstanceID(), ns))
		}
	}
	return patterns
}

// InvalidateCache forces the next Discover call to re-probe the cluster.
func (m *Manager) InvalidateCache() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.lastDiscovery = time.Time{}
	m.providers = nil
}

// GetResourceOwnership builds a reverse index from managed resources to their
// owning GitOps applications. For each app, it fetches the resource tree and
// creates an ownership entry for every resource, including the app's sync and
// health status. The ownership entries drive inline GitOps badges on any resource detail page.
func (m *Manager) GetResourceOwnership(ctx context.Context) ([]ResourceOwnerRef, error) {
	m.mu.RLock()
	providers := m.providers
	m.mu.RUnlock()

	var refs []ResourceOwnerRef

	lists := listApps(ctx, providers)
	for _, l := range lists {
		if l.err != nil {
			m.logger.Warn().Err(l.err).Str("provider", string(l.p.Kind())).Str("instance", l.p.InstanceID()).Msg("Failed to list applications from provider for the ownership map; the map has those it listed")
		}
	}

	eachManaged(lists, appNamespace, func(p Provider, app Application) {
		tree, err := p.GetApplicationTree(ctx, app.Namespace, app.Name, app.RawKind)
		if err != nil {
			m.logger.Debug().Err(err).Str("app", app.Namespace+"/"+app.Name).Msg("Skipping app tree for ownership map")
			return
		}

		lastSync := ""
		if app.LastSyncedAt != nil {
			lastSync = app.LastSyncedAt.Format(time.RFC3339)
		}

		for _, node := range tree {
			refs = append(refs, ResourceOwnerRef{
				Group:          node.Group,
				Kind:           node.Kind,
				Namespace:      node.Namespace,
				Name:           node.Name,
				AppName:        app.Name,
				AppNamespace:   app.Namespace,
				AppKind:        app.RawKind,
				Provider:       app.Provider,
				InstanceID:     app.InstanceID,
				SyncStatus:     app.SyncStatus,
				HealthStatus:   app.HealthStatus,
				LastSyncedAt:   lastSync,
				LastSyncCommit: app.LastSyncCommit,
			})
		}
	})

	return refs, nil
}

// GetManagedClusters computes the set of distinct destination clusters from
// all applications across all providers, with the errors of the
// installations whose applications couldn't be listed. This powers the
// multi-cluster view.
func (m *Manager) GetManagedClusters(ctx context.Context) ([]ManagedCluster, []InstanceError) {
	apps, failed := m.ListAllApplications(ctx)

	type clusterKey struct {
		name       string
		instanceID string
	}

	clusters := make(map[clusterKey]*ManagedCluster)

	for _, app := range apps {
		name := app.DestCluster
		if name == "" {
			name = ClusterNameFromServer(app.DestServer)
		}
		if name == "" {
			name = "in-cluster"
		}

		key := clusterKey{name: name, instanceID: app.InstanceID}
		c, ok := clusters[key]
		if !ok {
			c = &ManagedCluster{
				Name:       name,
				Server:     app.DestServer,
				Provider:   app.Provider,
				InstanceID: app.InstanceID,
				IsLocal:    name == "in-cluster",
			}
			clusters[key] = c
		}
		c.AppCount++
		switch app.HealthStatus {
		case HealthStatusHealthy:
			c.Healthy++
		case HealthStatusDegraded:
			c.Degraded++
		}
		if app.SyncStatus == SyncStatusOutOfSync {
			c.OutOfSync++
		}
	}

	result := make([]ManagedCluster, 0, len(clusters))
	for _, c := range clusters {
		result = append(result, *c)
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].IsLocal != result[j].IsLocal {
			return result[i].IsLocal // local first
		}
		return result[i].Name < result[j].Name
	})

	return result, failed
}

// GetTopology builds a hierarchy graph showing how controllers, apps, and
// clusters relate to each other, with the errors of the installations
// whose applications couldn't be listed. This powers the topology
// visualization.
func (m *Manager) GetTopology(ctx context.Context) ([]TopologyNode, []InstanceError) {
	m.mu.RLock()
	providers := m.providers
	m.mu.RUnlock()

	var nodes []TopologyNode

	apps, failed := m.ListAllApplications(ctx)
	appCounts := make(map[string]int, len(providers))
	for _, app := range apps {
		appCounts[app.InstanceID]++
	}

	// Add controller nodes.
	for _, p := range providers {
		healthy := p.Healthy(ctx)
		health := "Healthy"
		if !healthy {
			health = "Degraded"
		}
		nodes = append(nodes, TopologyNode{
			ID:         "ctrl:" + p.InstanceID(),
			Kind:       "controller",
			Label:      p.Name(),
			Provider:   p.Kind(),
			InstanceID: p.InstanceID(),
			Health:     health,
			AppCount:   appCounts[p.InstanceID()],
		})
	}

	// Add application and cluster nodes.

	clusterNodes := make(map[string]bool)

	for _, app := range apps {
		// Application node.
		appID := fmt.Sprintf("app:%s/%s", app.Namespace, app.Name)
		parentID := "ctrl:" + app.InstanceID
		if app.ManagedBy != "" {
			parentID = "app:" + app.ManagedBy
		}

		health := string(app.HealthStatus)
		nodes = append(nodes, TopologyNode{
			ID:         appID,
			Kind:       "app",
			Label:      app.Name,
			Provider:   app.Provider,
			InstanceID: app.InstanceID,
			Namespace:  app.Namespace,
			ParentID:   parentID,
			Health:     health,
		})

		// Cluster node (deduplicated).
		clusterName := app.DestCluster
		if clusterName == "" {
			clusterName = ClusterNameFromServer(app.DestServer)
		}
		if clusterName == "" {
			clusterName = "in-cluster"
		}
		clusterID := "cluster:" + clusterName
		if !clusterNodes[clusterID] {
			clusterNodes[clusterID] = true
			nodes = append(nodes, TopologyNode{
				ID:    clusterID,
				Kind:  "cluster",
				Label: clusterName,
			})
		}
	}

	// Count apps per cluster.
	clusterAppCount := make(map[string]int)
	for _, app := range apps {
		cn := app.DestCluster
		if cn == "" {
			cn = ClusterNameFromServer(app.DestServer)
		}
		if cn == "" {
			cn = "in-cluster"
		}
		clusterAppCount["cluster:"+cn]++
	}
	for i, n := range nodes {
		if n.Kind == "cluster" {
			nodes[i].AppCount = clusterAppCount[n.ID]
		}
	}

	return nodes, failed
}

// hasAPIGroup reports whether the cluster serves the API group.
func (m *Manager) hasAPIGroup(group string) bool {
	groups, err := k8s.ServedGroups(m.clientset.Discovery())
	if err != nil {
		m.logger.Debug().Err(err).Msg("Failed to query server groups for GitOps discovery")
		return false
	}
	return groups[group]
}

// detectAllArgoInstances scans all namespaces for ArgoCD controller deployments
// and returns the list of namespaces where ArgoCD is installed.
//
// This discovers the full set of ArgoCD installations, whether they're in
// argocd, argocd-staging, team-platform, or any other namespace.
func (m *Manager) detectAllArgoInstances(ctx context.Context) []string {
	deployments, err := m.clientset.AppsV1().Deployments("").List(ctx, metav1.ListOptions{})
	if err != nil {
		m.logger.Debug().Err(err).Msg("Failed to list deployments for ArgoCD multi-instance discovery")
		return m.detectArgoNamespaceFallback(ctx)
	}

	argoNames := map[string]bool{
		"argocd-server":                 true,
		"argocd-application-controller": true,
		"argocd-repo-server":            true,
	}

	nsSet := make(map[string]bool)
	for _, dep := range deployments.Items {
		if argoNames[dep.Name] {
			nsSet[dep.Namespace] = true
		}
		// Also check for labeled ArgoCD deployments (Helm installs with custom names).
		if labels := dep.Labels; labels != nil {
			if labels["app.kubernetes.io/part-of"] == "argocd" {
				nsSet[dep.Namespace] = true
			}
		}
	}

	result := make([]string, 0, len(nsSet))
	for ns := range nsSet {
		result = append(result, ns)
	}
	sort.Strings(result)
	return result
}

// detectArgoNamespaceFallback tries well-known ArgoCD namespace names.
func (m *Manager) detectArgoNamespaceFallback(ctx context.Context) []string {
	var found []string
	for _, ns := range []string{"argocd", "argo-cd", "argocd-system"} {
		_, err := m.clientset.CoreV1().Namespaces().Get(ctx, ns, metav1.GetOptions{})
		if err == nil {
			found = append(found, ns)
		}
	}
	return found
}

// detectAllFluxInstances scans all namespaces for Flux controller deployments.
func (m *Manager) detectAllFluxInstances(ctx context.Context) []string {
	deployments, err := m.clientset.AppsV1().Deployments("").List(ctx, metav1.ListOptions{})
	if err != nil {
		m.logger.Debug().Err(err).Msg("Failed to list deployments for Flux multi-instance discovery")
		return m.detectFluxNamespaceFallback(ctx)
	}

	fluxNames := map[string]bool{
		"source-controller":    true,
		"kustomize-controller": true,
		"helm-controller":      true,
	}

	nsSet := make(map[string]bool)
	for _, dep := range deployments.Items {
		if fluxNames[dep.Name] {
			nsSet[dep.Namespace] = true
		}
		if labels := dep.Labels; labels != nil {
			if labels["app.kubernetes.io/part-of"] == "flux" {
				nsSet[dep.Namespace] = true
			}
		}
	}

	result := make([]string, 0, len(nsSet))
	for ns := range nsSet {
		result = append(result, ns)
	}
	sort.Strings(result)
	return result
}

// detectFluxNamespaceFallback tries well-known Flux namespace names.
func (m *Manager) detectFluxNamespaceFallback(ctx context.Context) []string {
	var found []string
	for _, ns := range []string{"flux-system", "flux"} {
		_, err := m.clientset.CoreV1().Namespaces().Get(ctx, ns, metav1.GetOptions{})
		if err == nil {
			found = append(found, ns)
		}
	}
	return found
}

// resolveAppOfAppsHierarchy sets ManagedBy on child applications when the
// parent app lists them as managed resources (childCount > 0).
func (m *Manager) resolveAppOfAppsHierarchy(apps []Application) {
	// Build index of all apps by namespace/name.
	appIndex := make(map[string]int, len(apps))
	for i, a := range apps {
		appIndex[a.Namespace+"/"+a.Name] = i
	}

	// For each parent app (childCount > 0), find its children.
	for _, parent := range apps {
		if parent.ChildCount == 0 {
			continue
		}
		parentKey := parent.Namespace + "/" + parent.Name

		// Children are apps whose name appears as a managed resource of the parent.
		// We use heuristics: same project + same instance + label prefix matching.
		for i, child := range apps {
			if child.ManagedBy != "" {
				continue // already has a parent
			}
			if child.Namespace == parent.Namespace && child.Name != parent.Name {
				if parent.Project != "" && child.Project == parent.Project && child.InstanceID == parent.InstanceID {
					if child.Labels != nil {
						if strings.HasPrefix(child.Labels["app.kubernetes.io/instance"], parent.Name) {
							apps[i].ManagedBy = parentKey
						}
					}
				}
			}
		}
	}
}

// providerInfoLocked builds ProviderInfo for all providers. Must be called
// with at least a read lock held.
func (m *Manager) providerInfoLocked(ctx context.Context) []ProviderInfo {
	// Best-effort app counts, of the applications each installation manages.
	appCounts := make(map[string]int, len(m.providers))
	for _, app := range managed(listApps(ctx, m.providers), appNamespace) {
		appCounts[app.InstanceID]++
	}

	info := make([]ProviderInfo, 0, len(m.providers))
	for _, p := range m.providers {
		pi := ProviderInfo{
			Kind:       p.Kind(),
			InstanceID: p.InstanceID(),
			Name:       p.Name(),
			Version:    p.Version(),
			Healthy:    p.Healthy(ctx),
			AppCount:   appCounts[p.InstanceID()],
		}

		switch p.Kind() {
		case ProviderArgoCD:
			if ap, ok := p.(*ArgoCDProvider); ok {
				pi.Namespace = ap.controllerNamespace()
			}
		case ProviderFlux:
			if fp, ok := p.(*FluxProvider); ok {
				pi.Namespace = fp.controllerNamespace()
			}
		}

		info = append(info, pi)
	}
	return info
}
