// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package inventory

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/discovery"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/util"
)

// per-cluster scan timeout.
const clusterScanTimeout = 60 * time.Second

// Scanner discovers installed software across Kubernetes clusters. It
// keeps each cluster's inventory in memory for cacheTTL and writes none:
// drift scans compare live inventories.
type Scanner struct {
	kubeManager *k8s.KubeManager
	logger      zerolog.Logger

	// cacheMu protects the inventory cache.
	cacheMu  sync.RWMutex
	cache    map[string]*cachedInventory
	cacheTTL time.Duration
}

type cachedInventory struct {
	inventory *ClusterInventory
	fetchedAt time.Time
}

// NewScanner allocates and configures an Scanner.
func NewScanner(km *k8s.KubeManager, logger zerolog.Logger) *Scanner {
	return &Scanner{
		kubeManager: km,
		logger:      logger.With().Str("component", "inventory-scanner").Logger(),
		cache:       make(map[string]*cachedInventory),
		cacheTTL:    5 * time.Minute,
	}
}

// ScanCluster performs a full inventory scan of a single cluster.
func (s *Scanner) ScanCluster(ctx context.Context, contextName string) (*ClusterInventory, error) {
	// Check cache first.
	s.cacheMu.RLock()
	if cached, ok := s.cache[contextName]; ok && time.Since(cached.fetchedAt) < s.cacheTTL {
		s.cacheMu.RUnlock()
		return cached.inventory, nil
	}
	s.cacheMu.RUnlock()

	s.logger.Info().Str("context", contextName).Msg("Starting cluster inventory scan")

	scanCtx, cancel := context.WithTimeout(ctx, clusterScanTimeout)
	defer cancel()

	cc, err := s.kubeManager.GetClusterClient(contextName)
	if err != nil {
		return nil, fmt.Errorf("get cluster client for %s: %w", contextName, err)
	}

	inv := &ClusterInventory{
		ContextName: contextName,
		ScannedAt:   time.Now().UTC(),
	}

	// Discover K8s version and node count.
	s.scanClusterMeta(scanCtx, cc, inv)

	// Fan out sub-scans concurrently.
	var wg sync.WaitGroup
	var mu sync.Mutex

	// A sub-scan skips what isn't installed, marks its part unread when
	// KubeGlass may not list it (listFailure), and fails the scan when it
	// can't tell what is installed otherwise.
	scanFuncs := []struct {
		name string
		fn   func(context.Context, *k8s.ClusterClient, *ClusterInventory, *sync.Mutex) error
	}{
		{"operators", s.scanOperators},
		{"helm", s.scanHelmReleases},
		{"argocd", s.scanArgoCD},
		{"flux", s.scanFlux},
		{"crds", s.scanCRDs},
		{"addons", s.scanAddons},
	}

	var scanErr error
	for _, sf := range scanFuncs {
		wg.Add(1)
		util.SafeGoNamed("inventory-scan-"+sf.name, func() {
			defer wg.Done()
			if err := sf.fn(scanCtx, cc, inv, &mu); err != nil {
				mu.Lock()
				scanErr = errors.Join(scanErr, err)
				mu.Unlock()
			}
		})
	}
	wg.Wait()

	// Sub-scans cut short leave parts of the inventory out, which a drift
	// scan would report as missing: a scan that didn't finish is no scan,
	// and isn't cached.
	if err := scanCtx.Err(); err != nil {
		return nil, fmt.Errorf("the scan of %s didn't finish: %w", contextName, err)
	}
	if scanErr != nil {
		return nil, fmt.Errorf("scan %s: %w", contextName, scanErr)
	}

	// Update cache.
	s.cacheMu.Lock()
	s.cache[contextName] = &cachedInventory{inventory: inv, fetchedAt: time.Now()}
	s.cacheMu.Unlock()

	s.logger.Info().
		Str("context", contextName).
		Int("operators", len(inv.Operators)).
		Int("helm_releases", len(inv.HelmReleases)).
		Int("crds", len(inv.CRDs)).
		Int("gitops_apps", len(inv.GitOpsApps)).
		Int("addons", len(inv.Addons)).
		Msg("Cluster inventory scan complete")

	return inv, nil
}

// Sub-scanners (each is safe for concurrent use)

// scanClusterMeta populates K8s version, platform, provider, and node count.
func (s *Scanner) scanClusterMeta(ctx context.Context, cc *k8s.ClusterClient, inv *ClusterInventory) {
	// K8s version.
	if sv, err := discovery.ToServerVersionInterfaceWithContext(cc.Clientset.Discovery()).ServerVersionWithContext(ctx); err == nil {
		inv.KubernetesVersion = sv.GitVersion
		inv.Platform = sv.Platform
	}

	// Node count.
	if nodes, err := cc.Clientset.CoreV1().Nodes().List(ctx, metav1.ListOptions{Limit: 10000}); err == nil {
		inv.NodeCount = len(nodes.Items)
	}
}

// listFailure is what a sub-scan's failed list of what means for the
// scan: a kind the cluster doesn't serve isn't installed (nil); a refusal
// leaves part unknown, marked in inv.Unread (nil); anything else fails the
// scan, as a part that came back empty would be compared as nothing
// installed.
func listFailure(inv *ClusterInventory, mu *sync.Mutex, part, what string, err error) error {
	switch {
	case apierrors.IsNotFound(err):
		return nil
	case apierrors.IsForbidden(err):
		mu.Lock()
		if inv.Unread == nil {
			inv.Unread = map[string]string{}
		}
		inv.Unread[part] = err.Error()
		mu.Unlock()
		return nil
	}
	return fmt.Errorf("list %s: %w", what, err)
}

// scanOperators discovers OLM ClusterServiceVersions.
func (s *Scanner) scanOperators(ctx context.Context, cc *k8s.ClusterClient, inv *ClusterInventory, mu *sync.Mutex) error {
	csvGVR := schema.GroupVersionResource{
		Group: "operators.coreos.com", Version: "v1alpha1", Resource: "clusterserviceversions",
	}

	list, err := cc.DynamicClient.Resource(csvGVR).Namespace("").List(ctx, metav1.ListOptions{})
	if err != nil {
		// OLM not installed, or the list refused or failed.
		s.logger.Debug().Err(err).Str("context", inv.ContextName).Msg("ClusterServiceVersions not listed")
		return listFailure(inv, mu, PartOperators, "ClusterServiceVersions", err)
	}

	var operators []InstalledOperator
	for _, item := range list.Items {
		op := InstalledOperator{
			Name:      item.GetName(),
			Namespace: item.GetNamespace(),
		}

		// Extract version from spec.version.
		if version, ok, _ := unstructured.NestedString(item.Object, "spec", "version"); ok {
			op.Version = version
		}

		// Extract phase from status.phase.
		if phase, ok, _ := unstructured.NestedString(item.Object, "status", "phase"); ok {
			op.Health = phase
		}

		// Extract catalog source from status.catalogSource.
		if src, ok, _ := unstructured.NestedString(item.Object, "status", "catalogSource"); ok {
			op.Source = src
		}

		operators = append(operators, op)
	}

	mu.Lock()
	inv.Operators = operators
	mu.Unlock()
	return nil
}

// scanHelmReleases discovers Helm releases from secrets (owner=helm label).
func (s *Scanner) scanHelmReleases(ctx context.Context, cc *k8s.ClusterClient, inv *ClusterInventory, mu *sync.Mutex) error {
	secrets, err := cc.Clientset.CoreV1().Secrets("").List(ctx, metav1.ListOptions{
		LabelSelector: "owner=helm",
	})
	if err != nil {
		// KubeGlass's identity may not list Secrets there, as with the
		// chart's rbac.readSecrets off: which releases it has is unknown,
		// not none, and drift detection leaves them out.
		s.logger.Debug().Err(err).Str("context", inv.ContextName).Msg("Helm's release Secrets not listed")
		return listFailure(inv, mu, PartHelm, "Helm's release Secrets", err)
	}

	// Deduplicate: keep the highest revision per name+namespace, as helm
	// list does. The Secrets come in name order (v1, v10, v2...). A
	// revision in progress or being uninstalled gives way to the deployed
	// one while there is one: that is what runs, and helm list doesn't
	// show the other.
	type releaseKey struct{ name, ns string }
	type revision struct {
		release *HelmRelease
		number  int
	}
	latest := make(map[releaseKey]revision)
	deployed := make(map[releaseKey]revision)

	for _, secret := range secrets.Items {
		labels := secret.Labels
		relName := labels["name"]
		if relName == "" {
			continue
		}

		hr := &HelmRelease{
			Name:      relName,
			Namespace: secret.Namespace,
			Status:    labels["status"],
		}

		// Decode the Helm release data to get chart info.
		if releaseData, ok := secret.Data["release"]; ok {
			s.decodeHelmRelease(releaseData, hr)
		}

		key := releaseKey{relName, secret.Namespace}
		number, _ := strconv.Atoi(labels["version"])
		if existing, ok := latest[key]; !ok || number > existing.number {
			latest[key] = revision{release: hr, number: number}
		}
		if hr.Status == "deployed" {
			if existing, ok := deployed[key]; !ok || number > existing.number {
				deployed[key] = revision{release: hr, number: number}
			}
		}
	}

	var releases []HelmRelease
	for key, r := range latest {
		if inProgress(r.release.Status) {
			if d, ok := deployed[key]; ok {
				r = d
			}
		}
		// helm uninstall --keep-history keeps the records; helm list
		// doesn't list such a release.
		if r.release.Status == "uninstalled" {
			continue
		}
		releases = append(releases, *r.release)
	}

	mu.Lock()
	inv.HelmReleases = releases
	mu.Unlock()
	return nil
}

// inProgress reports whether a Helm release status is an install,
// upgrade, rollback or uninstall that hasn't ended.
func inProgress(status string) bool {
	switch status {
	case "pending-install", "pending-upgrade", "pending-rollback", "uninstalling":
		return true
	}
	return false
}

// decodeHelmRelease decodes Helm release secret data (base64 + gzip + JSON).
func (s *Scanner) decodeHelmRelease(data []byte, hr *HelmRelease) {
	// Helm stores releases as base64-encoded gzip-compressed JSON.
	decoded, err := base64.StdEncoding.DecodeString(string(data))
	if err != nil {
		return
	}

	reader, err := gzip.NewReader(bytes.NewReader(decoded))
	if err != nil {
		return
	}
	defer reader.Close()

	uncompressed, err := io.ReadAll(io.LimitReader(reader, 10<<20)) // 10 MiB cap - guards against zip-bomb secrets
	if err != nil {
		return
	}

	var release struct {
		Chart struct {
			Metadata struct {
				Name       string `json:"name"`
				Version    string `json:"version"`
				AppVersion string `json:"appVersion"`
			} `json:"metadata"`
		} `json:"chart"`
		Config map[string]any `json:"config"`
		Info   struct {
			Status string `json:"status"`
		} `json:"info"`
	}

	if err := json.Unmarshal(uncompressed, &release); err != nil {
		return
	}

	hr.Chart = release.Chart.Metadata.Name
	hr.ChartVersion = release.Chart.Metadata.Version
	hr.AppVersion = release.Chart.Metadata.AppVersion
	if release.Info.Status != "" {
		hr.Status = release.Info.Status
	}

	// Compute values hash for drift comparison.
	if release.Config != nil {
		if configJSON, err := json.Marshal(release.Config); err == nil {
			hash := sha256.Sum256(configJSON)
			hr.ValuesHash = fmt.Sprintf("%x", hash[:8])
		}
	}
}

// scanArgoCD discovers ArgoCD Applications.
func (s *Scanner) scanArgoCD(ctx context.Context, cc *k8s.ClusterClient, inv *ClusterInventory, mu *sync.Mutex) error {
	appGVR := schema.GroupVersionResource{
		Group: "argoproj.io", Version: "v1alpha1", Resource: "applications",
	}

	list, err := cc.DynamicClient.Resource(appGVR).Namespace("").List(ctx, metav1.ListOptions{})
	if err != nil {
		s.logger.Debug().Err(err).Str("context", inv.ContextName).Msg("Argo CD Applications not listed")
		return listFailure(inv, mu, PartGitOps, "Argo CD Applications", err)
	}

	var apps []GitOpsApp
	for _, item := range list.Items {
		app := GitOpsApp{
			Name:      item.GetName(),
			Namespace: item.GetNamespace(),
			Type:      "ArgoCD",
		}

		if syncStatus, ok, _ := unstructured.NestedString(item.Object, "status", "sync", "status"); ok {
			app.SyncStatus = syncStatus
		}
		if healthStatus, ok, _ := unstructured.NestedString(item.Object, "status", "health", "status"); ok {
			app.HealthStatus = healthStatus
		}
		if repoURL, ok, _ := unstructured.NestedString(item.Object, "spec", "source", "repoURL"); ok {
			app.RepoURL = repoURL
		}
		if targetRev, ok, _ := unstructured.NestedString(item.Object, "spec", "source", "targetRevision"); ok {
			app.TargetRevision = targetRev
		}
		if actualRev, ok, _ := unstructured.NestedString(item.Object, "status", "sync", "revision"); ok {
			app.ActualRevision = actualRev
		}

		apps = append(apps, app)
	}

	mu.Lock()
	inv.GitOpsApps = append(inv.GitOpsApps, apps...)
	mu.Unlock()
	return nil
}

// scanFlux discovers Flux Kustomizations and HelmReleases.
func (s *Scanner) scanFlux(ctx context.Context, cc *k8s.ClusterClient, inv *ClusterInventory, mu *sync.Mutex) error {
	var apps []GitOpsApp

	// Flux Kustomizations.
	kustomGVR := schema.GroupVersionResource{
		Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Resource: "kustomizations",
	}
	list, err := cc.DynamicClient.Resource(kustomGVR).Namespace("").List(ctx, metav1.ListOptions{})
	if err != nil {
		if fail := listFailure(inv, mu, PartGitOps, "Flux Kustomizations", err); fail != nil {
			return fail
		}
	} else {
		for _, item := range list.Items {
			app := GitOpsApp{
				Name:      item.GetName(),
				Namespace: item.GetNamespace(),
				Type:      "Flux",
			}
			app.SyncStatus, app.HealthStatus = extractFluxStatus(item)
			if rev, ok, _ := unstructured.NestedString(item.Object, "status", "lastAppliedRevision"); ok {
				app.ActualRevision = rev
			}
			if ref, ok, _ := unstructured.NestedString(item.Object, "spec", "sourceRef", "name"); ok {
				app.RepoURL = ref
			}
			apps = append(apps, app)
		}
	}

	// Flux HelmReleases.
	helmGVR := schema.GroupVersionResource{
		Group: "helm.toolkit.fluxcd.io", Version: "v2", Resource: "helmreleases",
	}
	list, err = cc.DynamicClient.Resource(helmGVR).Namespace("").List(ctx, metav1.ListOptions{})
	if err != nil {
		if fail := listFailure(inv, mu, PartGitOps, "Flux HelmReleases", err); fail != nil {
			return fail
		}
	} else {
		for _, item := range list.Items {
			app := GitOpsApp{
				Name:      item.GetName(),
				Namespace: item.GetNamespace(),
				Type:      "Flux",
			}
			app.SyncStatus, app.HealthStatus = extractFluxStatus(item)
			if rev, ok, _ := unstructured.NestedString(item.Object, "status", "lastAppliedRevision"); ok {
				app.ActualRevision = rev
			}
			apps = append(apps, app)
		}
	}

	if len(apps) == 0 {
		s.logger.Debug().Str("context", inv.ContextName).Msg("Flux not detected")
		return nil
	}

	mu.Lock()
	inv.GitOpsApps = append(inv.GitOpsApps, apps...)
	mu.Unlock()
	return nil
}

// extractFluxStatus reads the Ready condition from a Flux resource.
func extractFluxStatus(item unstructured.Unstructured) (syncStatus, healthStatus string) {
	conditions, ok, _ := unstructured.NestedSlice(item.Object, "status", "conditions")
	if !ok {
		return "Unknown", "Unknown"
	}
	for _, c := range conditions {
		cond, ok := c.(map[string]any)
		if !ok {
			continue
		}
		if condType, _ := cond["type"].(string); condType == "Ready" {
			status, _ := cond["status"].(string)
			if status == "True" {
				return "Synced", "Healthy"
			}
			reason, _ := cond["reason"].(string)
			return "OutOfSync", reason
		}
	}
	return "Unknown", "Unknown"
}

// scanCRDs discovers all Custom Resource Definitions.
func (s *Scanner) scanCRDs(ctx context.Context, cc *k8s.ClusterClient, inv *ClusterInventory, mu *sync.Mutex) error {
	crdGVR := schema.GroupVersionResource{
		Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions",
	}

	list, err := cc.DynamicClient.Resource(crdGVR).List(ctx, metav1.ListOptions{})
	if err != nil {
		s.logger.Debug().Err(err).Str("context", inv.ContextName).Msg("CRDs not listed")
		return listFailure(inv, mu, PartCRDs, "CustomResourceDefinitions", err)
	}

	var crds []InstalledCRD
	for _, item := range list.Items {
		crd := InstalledCRD{}

		if group, ok, _ := unstructured.NestedString(item.Object, "spec", "group"); ok {
			crd.Group = group
		}
		if kind, ok, _ := unstructured.NestedString(item.Object, "spec", "names", "kind"); ok {
			crd.Kind = kind
		}
		if scope, ok, _ := unstructured.NestedString(item.Object, "spec", "scope"); ok {
			crd.Scope = scope
		}

		// Extract versions and identify stored version.
		if versions, ok, _ := unstructured.NestedSlice(item.Object, "spec", "versions"); ok {
			for _, v := range versions {
				vm, ok := v.(map[string]any)
				if !ok {
					continue
				}
				name, _ := vm["name"].(string)
				if name != "" {
					crd.Versions = append(crd.Versions, name)
				}
				if storage, _ := vm["storage"].(bool); storage {
					crd.StoredVersion = name
				}
			}
		}

		crds = append(crds, crd)
	}

	mu.Lock()
	inv.CRDs = crds
	mu.Unlock()
	return nil
}

// scanAddons detects well-known ecosystem add-ons and attempts version discovery.
func (s *Scanner) scanAddons(ctx context.Context, cc *k8s.ClusterClient, inv *ClusterInventory, mu *sync.Mutex) error {
	// Well-known add-ons with their detection deployments.
	probes := []struct {
		name       string
		namespace  string
		deployment string
		apiGroup   string
	}{
		{"istio", "istio-system", "istiod", "networking.istio.io"},
		{"cert-manager", "cert-manager", "cert-manager", "cert-manager.io"},
		{"crossplane", "crossplane-system", "crossplane", "apiextensions.crossplane.io"},
		{"velero", "velero", "velero", "velero.io"},
		{"kyverno", "kyverno", "kyverno-admission-controller", "kyverno.io"},
		{"keda", "keda", "keda-operator", "keda.sh"},
	}

	var addons []DetectedAddon
	// The cluster's API groups, read once when a probe needs them. Without
	// them no add-on could be told present, and every one the reference
	// has would read as missing: the scan fails.
	var groups map[string]bool
	hasAPIGroup := func(group string) (bool, error) {
		if groups == nil {
			var err error
			if groups, err = k8s.ServedGroups(cc.Clientset.Discovery()); err != nil {
				return false, fmt.Errorf("list API groups for add-on detection: %w", err)
			}
		}
		return groups[group], nil
	}

	for _, probe := range probes {
		// Check if API group exists by trying to list. If the API group is present,
		// the add-on is considered detected.
		addon := DetectedAddon{
			Name:            probe.name,
			Namespace:       probe.namespace,
			DetectionMethod: "deployment",
		}

		// Try to get the deployment to extract version from image tag.
		deploy, err := cc.Clientset.AppsV1().Deployments(probe.namespace).Get(ctx, probe.deployment, metav1.GetOptions{})
		if err != nil {
			// No such Deployment, or one KubeGlass may not read: the API
			// group tells. Any other failure tells nothing.
			if !apierrors.IsNotFound(err) && !apierrors.IsForbidden(err) {
				return fmt.Errorf("get the %s Deployment: %w", probe.name, err)
			}
			has, groupErr := hasAPIGroup(probe.apiGroup)
			if groupErr != nil {
				return groupErr
			}
			if has {
				addon.DetectionMethod = "api-group"
				addons = append(addons, addon)
			}
			continue
		}

		// Extract version from first container image tag.
		if len(deploy.Spec.Template.Spec.Containers) > 0 {
			image := deploy.Spec.Template.Spec.Containers[0].Image
			if idx := strings.LastIndex(image, ":"); idx != -1 {
				addon.Version = strings.TrimPrefix(image[idx+1:], "v")
			}
		}

		addons = append(addons, addon)
	}

	// OPA Gatekeeper - different naming.
	if deploy, err := cc.Clientset.AppsV1().Deployments("gatekeeper-system").Get(ctx, "gatekeeper-controller-manager", metav1.GetOptions{}); err == nil {
		addon := DetectedAddon{
			Name: "opa-gatekeeper", Namespace: "gatekeeper-system",
			DetectionMethod: "deployment",
		}
		if len(deploy.Spec.Template.Spec.Containers) > 0 {
			image := deploy.Spec.Template.Spec.Containers[0].Image
			if idx := strings.LastIndex(image, ":"); idx != -1 {
				addon.Version = strings.TrimPrefix(image[idx+1:], "v")
			}
		}
		addons = append(addons, addon)
	} else {
		if !apierrors.IsNotFound(err) && !apierrors.IsForbidden(err) {
			return fmt.Errorf("get the Gatekeeper Deployment: %w", err)
		}
		has, groupErr := hasAPIGroup("constraints.gatekeeper.sh")
		if groupErr != nil {
			return groupErr
		}
		if has {
			addons = append(addons, DetectedAddon{Name: "opa-gatekeeper", DetectionMethod: "api-group"})
		}
	}

	if len(addons) > 0 {
		mu.Lock()
		inv.Addons = addons
		mu.Unlock()
	}
	return nil
}

// SetCacheTTL configures the inventory cache TTL.
func (s *Scanner) SetCacheTTL(d time.Duration) {
	s.cacheMu.Lock()
	s.cacheTTL = d
	s.cacheMu.Unlock()
}

// init sets the package-level default logger.
func init() {
	log.Logger = log.With().Str("pkg", "inventory").Logger()
}
