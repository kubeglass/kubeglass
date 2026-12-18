// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Architecture Decision:
// Different Kubernetes distributions (OpenShift, EKS, AKS, GKE, k3s, minikube,
// kind, Rancher, etc.) have different capabilities, custom resources, and
// operational characteristics.
package k8s

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	"github.com/kubeglass/kubeglass/internal/util"
)

// ClusterProvider represents the detected Kubernetes distribution/platform.
type ClusterProvider string

const (
	// ProviderOpenShift indicates a Red Hat OpenShift cluster.
	ProviderOpenShift ClusterProvider = "openshift"

	// ProviderOKD indicates an OKD (open-source OpenShift) cluster.
	ProviderOKD ClusterProvider = "okd"

	// ProviderEKS indicates an Amazon Elastic Kubernetes Service cluster.
	ProviderEKS ClusterProvider = "eks"

	// ProviderAKS indicates an Azure Kubernetes Service cluster.
	ProviderAKS ClusterProvider = "aks"

	// ProviderGKE indicates a Google Kubernetes Engine cluster.
	ProviderGKE ClusterProvider = "gke"

	// ProviderK3s indicates a Rancher K3s lightweight cluster.
	ProviderK3s ClusterProvider = "k3s"

	// ProviderK0s indicates a k0s zero-friction cluster.
	ProviderK0s ClusterProvider = "k0s"

	// ProviderMicroK8s indicates a Canonical MicroK8s cluster.
	ProviderMicroK8s ClusterProvider = "microk8s"

	// ProviderMinikube indicates a local Minikube cluster.
	ProviderMinikube ClusterProvider = "minikube"

	// ProviderKind indicates a Kind (Kubernetes-in-Docker) cluster.
	ProviderKind ClusterProvider = "kind"

	// ProviderDockerDesktop indicates a Docker Desktop Kubernetes cluster.
	ProviderDockerDesktop ClusterProvider = "docker-desktop"

	// ProviderRancher indicates a Rancher-managed cluster (RKE/RKE2).
	ProviderRancher ClusterProvider = "rancher"

	// ProviderTanzu indicates a VMware Tanzu Kubernetes cluster.
	ProviderTanzu ClusterProvider = "tanzu"

	// ProviderCodeReady indicates a Red Hat CodeReady Containers cluster.
	ProviderCodeReady ClusterProvider = "codeready"

	// ProviderARO indicates an Azure Red Hat OpenShift cluster.
	ProviderARO ClusterProvider = "aro"

	// ProviderROSA indicates a Red Hat OpenShift Service on AWS cluster.
	ProviderROSA ClusterProvider = "rosa"

	// ProviderOKE indicates an Oracle Container Engine for Kubernetes cluster.
	ProviderOKE ClusterProvider = "oke"

	// ProviderDOKS indicates a DigitalOcean Kubernetes Service cluster.
	ProviderDOKS ClusterProvider = "doks"

	// ProviderLKE indicates a Linode Kubernetes Engine cluster.
	ProviderLKE ClusterProvider = "lke"

	// ProviderCivo indicates a Civo Kubernetes cluster.
	ProviderCivo ClusterProvider = "civo"

	// ProviderVKE indicates a Vultr Kubernetes Engine cluster.
	ProviderVKE ClusterProvider = "vke"

	// ProviderScaleway indicates a Scaleway Kapsule Kubernetes cluster.
	ProviderScaleway ClusterProvider = "scaleway"

	// ProviderK3d indicates a k3d (k3s-in-Docker) local cluster.
	ProviderK3d ClusterProvider = "k3d"

	// ProviderOrbStack indicates an OrbStack Kubernetes cluster (macOS).
	ProviderOrbStack ClusterProvider = "orbstack"

	// ProviderRancherDesktop indicates a Rancher Desktop Kubernetes cluster.
	ProviderRancherDesktop ClusterProvider = "rancher-desktop"

	// ProviderPodmanDesktop indicates a Podman Desktop Kubernetes cluster.
	ProviderPodmanDesktop ClusterProvider = "podman-desktop"

	// ProviderColima indicates a Colima (Lima-based) Kubernetes cluster.
	ProviderColima ClusterProvider = "colima"

	// ProviderTalos indicates a Talos Linux (Sidero) immutable Kubernetes cluster.
	ProviderTalos ClusterProvider = "talos"

	// ProviderGeneric indicates a standard upstream Kubernetes cluster
	// without a detected specific distribution.
	ProviderGeneric ClusterProvider = "kubernetes"
)

// Detection configuration constants.

const (
	// nodeListLimit is the maximum number of nodes to fetch when detecting
	// the cluster provider from node labels.
	nodeListLimit = 10
)

// capabilityProbe defines a mapping from API group names to a ClusterInfo
// capability flag. If any of the listed groups is present in the cluster, the
// setter is called to enable the corresponding capability.
//
// This table-driven approach makes it trivial to add new capability probes
// without modifying the detection loop.
type capabilityProbe struct {
	// groups contains one or more API group names. If any is present in the
	// cluster, the capability is considered available.
	groups []string

	// set enables the corresponding capability flag on ClusterInfo.
	set func(info *ClusterInfo)
}

// capabilityProbes is the table of API-group-based capability detections.
// Each entry maps one or more API groups (OR logic) to a setter that flips
// the appropriate boolean on ClusterInfo.
//
// Note: detectFromAPIGroups already fetches all groups once via
// pd.discovery.Groups() and filters locally with a map, so this table
// is already O(1) per probe rather than O(N) API round-trips.
var capabilityProbes = []capabilityProbe{
	{groups: []string{"metrics.k8s.io"}, set: func(i *ClusterInfo) { i.HasMetricsServer = true }},
	{groups: []string{"monitoring.coreos.com"}, set: func(i *ClusterInfo) { i.HasPrometheus = true }},
	{groups: []string{"networking.istio.io", "security.istio.io"}, set: func(i *ClusterInfo) { i.HasIstio = true }},
	{groups: []string{"cert-manager.io"}, set: func(i *ClusterInfo) { i.HasCertManager = true }},
	{groups: []string{"argoproj.io"}, set: func(i *ClusterInfo) { i.HasArgoCD = true }},
	{groups: []string{"serving.knative.dev", "eventing.knative.dev"}, set: func(i *ClusterInfo) { i.HasKnative = true }},
	{groups: []string{"source.toolkit.fluxcd.io", "kustomize.toolkit.fluxcd.io", "helm.toolkit.fluxcd.io"}, set: func(i *ClusterInfo) { i.HasFluxCD = true }},
	{groups: []string{"apiextensions.crossplane.io", "pkg.crossplane.io"}, set: func(i *ClusterInfo) { i.HasCrossplane = true }},
	{groups: []string{"pulumi.com"}, set: func(i *ClusterInfo) { i.HasPulumi = true }},
	{groups: []string{"infra.contrib.fluxcd.io", "app.terraform.io"}, set: func(i *ClusterInfo) { i.HasTerraform = true }},
	{groups: []string{"services.k8s.aws"}, set: func(i *ClusterInfo) { i.HasACK = true }},
	{groups: []string{"serviceoperator.azure.com", "azure.com"}, set: func(i *ClusterInfo) { i.HasASO = true }},
	{groups: []string{"cnrm.cloud.google.com"}, set: func(i *ClusterInfo) { i.HasKCC = true }},
	{groups: []string{"velero.io"}, set: func(i *ClusterInfo) { i.HasVelero = true }},
	{groups: []string{"gateway.networking.k8s.io"}, set: func(i *ClusterInfo) { i.HasGatewayAPI = true }},
	{groups: []string{"constraints.gatekeeper.sh", "templates.gatekeeper.sh"}, set: func(i *ClusterInfo) { i.HasOPA = true }},
	{groups: []string{"kyverno.io"}, set: func(i *ClusterInfo) { i.HasKyverno = true }},
	{groups: []string{"autoscaling.k8s.io"}, set: func(i *ClusterInfo) { i.HasVPA = true }},
	{groups: []string{"coordination.k8s.io"}, set: func(i *ClusterInfo) { i.HasLeases = true }},
	{groups: []string{"keda.sh"}, set: func(i *ClusterInfo) { i.HasKEDA = true }},
	// OpenShift-specific resource capabilities.
	{groups: []string{"project.openshift.io"}, set: func(i *ClusterInfo) { i.SupportsProjects = true }},
	{groups: []string{"route.openshift.io"}, set: func(i *ClusterInfo) { i.SupportsRoutes = true }},
	{groups: []string{"apps.openshift.io"}, set: func(i *ClusterInfo) { i.SupportsDeploymentConfigs = true }},
	{groups: []string{"build.openshift.io"}, set: func(i *ClusterInfo) { i.SupportsBuildConfigs = true }},
	{groups: []string{"image.openshift.io"}, set: func(i *ClusterInfo) { i.SupportsImageStreams = true }},
}

// ClusterInfo holds thorough information about the connected cluster.
// This is used by the frontend to adapt the UI based on the cluster's
// capabilities, provider, and version.
type ClusterInfo struct {
	// Provider is the detected Kubernetes distribution.
	Provider ClusterProvider `json:"provider"`

	// ProviderDisplayName is a human-friendly name for display in the UI.
	ProviderDisplayName string `json:"providerDisplayName"`

	// KubernetesVersion is the server's Kubernetes version (e.g., "v1.28.3").
	KubernetesVersion string `json:"kubernetesVersion"`

	// Platform is the K8s platform string (e.g., "linux/amd64").
	Platform string `json:"platform"`

	// GitVersion is the raw server version string (may differ from K8s version
	// on distributions like OpenShift that report their own version).
	GitVersion string `json:"gitVersion"`

	// IsOpenShift indicates if the cluster is an OpenShift cluster.
	// When true, the frontend should show OpenShift-specific UI sections
	// (Routes, DeploymentConfigs, BuildConfigs, ImageStreams, Projects).
	IsOpenShift bool `json:"isOpenShift"`

	// HasMetricsServer indicates if the metrics.k8s.io API is available.
	HasMetricsServer bool `json:"hasMetricsServer"`

	// HasPrometheus indicates if Prometheus CRDs (ServiceMonitor, etc.) are detected.
	HasPrometheus bool `json:"hasPrometheus"`

	// HasIstio indicates if Istio CRDs (VirtualService, etc.) are detected.
	HasIstio bool `json:"hasIstio"`

	// HasCertManager indicates if cert-manager CRDs are detected.
	HasCertManager bool `json:"hasCertManager"`

	// HasArgoCD indicates if Argo CD's Application CRD is installed.
	HasArgoCD bool `json:"hasArgoCD"`

	// HasArgoRollouts indicates if Argo Rollouts' Rollout CRD is installed.
	// It shares the argoproj.io group with Argo CD.
	HasArgoRollouts bool `json:"hasArgoRollouts"`

	// HasKnative indicates if Knative CRDs are detected.
	HasKnative bool `json:"hasKnative"`

	// HasFluxCD indicates if Flux CD CRDs are detected.
	HasFluxCD bool `json:"hasFluxCD"`

	// HasCrossplane indicates if Crossplane CRDs are detected.
	HasCrossplane bool `json:"hasCrossplane"`

	// HasPulumi indicates if Pulumi Kubernetes Operator CRDs are detected.
	HasPulumi bool `json:"hasPulumi"`

	// HasTerraform indicates if Terraform operator CRDs (tf-controller or TFC operator) are detected.
	HasTerraform bool `json:"hasTerraform"`

	// HasACK indicates if AWS Controllers for Kubernetes CRDs are detected.
	HasACK bool `json:"hasACK"`

	// HasASO indicates if Azure Service Operator CRDs are detected.
	HasASO bool `json:"hasASO"`

	// HasKCC indicates if Google Config Connector CRDs are detected.
	HasKCC bool `json:"hasKCC"`

	// HasVelero indicates if Velero backup CRDs are detected.
	HasVelero bool `json:"hasVelero"`

	// HasGatewayAPI indicates if Gateway API CRDs are detected.
	HasGatewayAPI bool `json:"hasGatewayAPI"`

	// HasOPA indicates if OPA Gatekeeper CRDs are detected.
	HasOPA bool `json:"hasOPA"`

	// HasKyverno indicates if Kyverno policy CRDs are detected.
	HasKyverno bool `json:"hasKyverno"`

	// HasVPA is true when VerticalPodAutoscaler CRDs (autoscaling.k8s.io) are installed.
	HasVPA bool `json:"hasVPA"`

	// HasLeases is true when the coordination.k8s.io API group is available.
	// This is standard in K8s 1.14+ but may be absent in very old or stripped clusters.
	HasLeases bool `json:"hasLeases"`

	// HasKEDA is true when KEDA (keda.sh) CRDs are installed for event-driven autoscaling.
	HasKEDA bool `json:"hasKEDA"`

	// SupportsProjects is true when OpenShift Projects (namespace alternative) are available.
	SupportsProjects bool `json:"supportsProjects"`

	// SupportsRoutes is true when OpenShift Routes are available.
	SupportsRoutes bool `json:"supportsRoutes"`

	// SupportsDeploymentConfigs is true when OpenShift DeploymentConfigs are available.
	SupportsDeploymentConfigs bool `json:"supportsDeploymentConfigs"`

	// SupportsBuildConfigs is true when OpenShift BuildConfigs are available.
	SupportsBuildConfigs bool `json:"supportsBuildConfigs"`

	// SupportsImageStreams is true when OpenShift ImageStreams are available.
	SupportsImageStreams bool `json:"supportsImageStreams"`

	// OpenShiftVersion is the OpenShift version if running on OpenShift (e.g., "4.14").
	OpenShiftVersion string `json:"openShiftVersion,omitempty"`

	// AvailableAPIGroups lists the well-known API groups found in the cluster.
	AvailableAPIGroups []string `json:"availableApiGroups"`

	// NodeCount is the total number of nodes in the cluster.
	NodeCount int `json:"nodeCount"`

	// NamespaceCount is the total number of namespaces.
	NamespaceCount int `json:"namespaceCount"`

	// DetectedAt records when this detection was last performed.
	DetectedAt time.Time `json:"detectedAt"`

	// Server-side feature flags (set by the API layer, not by Detect).

	// LocalShellEnabled indicates whether the local shell feature is available.
	// Auto-enabled when running outside a cluster in development mode; otherwise
	// requires explicit opt-in via KUBEGLASS_ENABLE_LOCAL_SHELL=true.
	// The frontend uses this to show/hide the "Local Shell" option in the
	// terminal type picker.
	LocalShellEnabled bool `json:"localShellEnabled"`

	// LocalShellOff says why --local-shell didn't turn the local shell on
	// ("exposed", "read_only", "auth_mode", "in_cluster", "windows"), or is
	// empty.
	LocalShellOff string `json:"localShellOff,omitempty"`

	// MCPHTTP is whether KubeGlass serves MCP over HTTP at /mcp (under the
	// base path), for AI clients on this computer.
	MCPHTTP bool `json:"mcpHttp"`

	// MCPHTTPOff says why it doesn't ("auth_mode", "exposed"), or is
	// empty.
	MCPHTTPOff string `json:"mcpHttpOff,omitempty"`

	// IsInCluster is true when KubeGlass runs in a pod, set by the API
	// layer: a shell whose KubeGlass stops there says to wait for it.
	IsInCluster bool `json:"isInCluster"`
}

// ProviderDetector discovers and caches cluster provider information.
// It inspects the API server version, well-known API groups, and node labels
// to identify the Kubernetes distribution and installed ecosystem components.
// Results are cached after the first successful Detect call and can be
// retrieved via Info().
type ProviderDetector struct {
	mu        sync.RWMutex
	client    kubernetes.Interface
	discovery *ResourceDiscovery
	info      *ClusterInfo
	logger    zerolog.Logger
	// redetecting is set while Info's detection runs, so one runs at a time.
	redetecting atomic.Bool
}

// redetectTimeout bounds the detection Info starts when the cluster's API
// groups changed.
const redetectTimeout = 30 * time.Second

// NewProviderDetector initializes cloud provider detection with the given clients.
//
//	capability detection. Must have completed at least one refresh before
//	Detect is called.
func NewProviderDetector(client kubernetes.Interface, disc *ResourceDiscovery) *ProviderDetector {
	return &ProviderDetector{
		client:    client,
		discovery: disc,
		logger:    log.With().Str("component", "provider-detector").Logger(),
	}
}

// UpdateClient updates the Kubernetes client used for detection.
// Called after a context switch to re-detect against the new cluster.
func (pd *ProviderDetector) UpdateClient(client kubernetes.Interface) {
	pd.mu.Lock()
	defer pd.mu.Unlock()
	pd.client = client
}

// Detect performs cluster provider detection and caches the result.
// Should be called after discovery has completed its initial refresh so that
// API group information is available for capability detection.
//
// Detection checks /version for distribution identifiers, inspects API groups
// for OpenShift markers and ecosystem CRDs, examines node labels for
// cloud-provider hints, and counts namespaces. For OpenShift clusters it also
// queries the ClusterVersion resource.
func (pd *ProviderDetector) Detect(ctx context.Context) (*ClusterInfo, error) {
	pd.logger.Info().Msg("Detecting cluster provider and capabilities")

	info := &ClusterInfo{
		Provider:            ProviderGeneric,
		ProviderDisplayName: "Kubernetes",
		DetectedAt:          time.Now(),
		AvailableAPIGroups:  make([]string, 0),
	}

	// get server version.
	sv, err := pd.client.Discovery().ServerVersion()
	if err != nil {
		pd.logger.Warn().Err(err).Msg("Failed to get server version")
	} else {
		info.KubernetesVersion = sv.GitVersion
		info.Platform = sv.Platform
		info.GitVersion = sv.GitVersion

		// Detect provider from version string.
		pd.detectFromVersion(info, sv.GitVersion)
	}

	// check for well-known API groups.
	pd.detectFromAPIGroups(info)

	// check node labels for provider hints.
	pd.detectFromNodes(ctx, info)

	// count namespaces.
	pd.countNamespaces(ctx, info)

	// detect OpenShift version if applicable.
	if info.IsOpenShift {
		pd.detectOpenShiftVersion(ctx, info)
	}

	// Cache the result.
	pd.mu.Lock()
	pd.info = info
	pd.mu.Unlock()

	pd.logger.Info().
		Str("provider", string(info.Provider)).
		Str("display_name", info.ProviderDisplayName).
		Str("k8s_version", info.KubernetesVersion).
		Bool("openshift", info.IsOpenShift).
		Bool("metrics_server", info.HasMetricsServer).
		Int("nodes", info.NodeCount).
		Int("namespaces", info.NamespaceCount).
		Msg("Cluster provider detection complete")

	return info, nil
}

// Info returns the cached cluster info, or nil before Detect. When
// discovery has found other API groups since (an add-on such as Argo CD,
// Flux or cert-manager installed or removed while KubeGlass runs), it
// detects again in the background, so a later Info has them: without it,
// the cluster KubeGlass started on kept the capabilities it had then.
func (pd *ProviderDetector) Info() *ClusterInfo {
	pd.mu.RLock()
	info := pd.info
	pd.mu.RUnlock()
	if info != nil && pd.groupsChanged(info) && pd.redetecting.CompareAndSwap(false, true) {
		util.SafeGoNamed("provider-redetect-groups", func() {
			defer pd.redetecting.Store(false)
			ctx, cancel := context.WithTimeout(context.Background(), redetectTimeout)
			defer cancel()
			pd.logger.Info().Msg("The cluster's API groups changed: detecting its capabilities again")
			_, _ = pd.Detect(ctx)
		})
	}
	return info
}

// groupsChanged reports whether discovery's API groups differ from the ones
// info was detected with. Discovery with no groups (not run yet, or failed)
// is no change.
func (pd *ProviderDetector) groupsChanged(info *ClusterInfo) bool {
	if pd.discovery == nil {
		return false
	}
	groups := pd.discovery.Groups()
	if len(groups) == 0 {
		return false
	}
	if len(groups) != len(info.AvailableAPIGroups) {
		return true
	}
	had := make(map[string]bool, len(info.AvailableAPIGroups))
	for _, g := range info.AvailableAPIGroups {
		had[g] = true
	}
	for _, g := range groups {
		if !had[g.Name] {
			return true
		}
	}
	return false
}

// detectFromVersion extracts provider hints from the Kubernetes version string.
func (pd *ProviderDetector) detectFromVersion(info *ClusterInfo, gitVersion string) {
	lower := strings.ToLower(gitVersion)

	switch {
	case strings.Contains(lower, "+k3s"):
		info.Provider = ProviderK3s
		info.ProviderDisplayName = "K3s"

	case strings.Contains(lower, "+k0s"):
		info.Provider = ProviderK0s
		info.ProviderDisplayName = "k0s"

	case strings.Contains(lower, "+rke2"):
		info.Provider = ProviderRancher
		info.ProviderDisplayName = "Rancher RKE2"

	case strings.Contains(lower, "-gke."):
		info.Provider = ProviderGKE
		info.ProviderDisplayName = "Google Kubernetes Engine"

	case strings.Contains(lower, "-eks-"):
		info.Provider = ProviderEKS
		info.ProviderDisplayName = "Amazon EKS"

	// AKS version strings look like v1.28.5-hotfix.20240119
	case strings.Contains(lower, "-hotfix."):
		info.Provider = ProviderAKS
		info.ProviderDisplayName = "Azure Kubernetes Service"

	// OpenShift versions look like: v1.27.8+4fab27b or contain "okd"
	case strings.Contains(lower, "+okd"):
		info.Provider = ProviderOKD
		info.ProviderDisplayName = "OKD (OpenShift Origin)"
		info.IsOpenShift = true

	// MicroK8s often reports "microk8s" in the build metadata
	case strings.Contains(lower, "microk8s"):
		info.Provider = ProviderMicroK8s
		info.ProviderDisplayName = "MicroK8s"

	// Talos Linux reports "talos" in the version string
	case strings.Contains(lower, "talos"):
		info.Provider = ProviderTalos
		info.ProviderDisplayName = "Talos Linux"

	// CodeReady Containers
	case strings.Contains(lower, "crc"):
		info.Provider = ProviderCodeReady
		info.ProviderDisplayName = "CodeReady Containers"
		info.IsOpenShift = true
	}
}

// detectFromAPIGroups checks available API groups for provider-specific ones
// and applies the table-driven capabilityProbes to set ecosystem flags.
func (pd *ProviderDetector) detectFromAPIGroups(info *ClusterInfo) {
	if pd.discovery == nil {
		return
	}

	groups := pd.discovery.Groups()
	groupNames := make(map[string]bool, len(groups))
	for _, g := range groups {
		groupNames[g.Name] = true
		info.AvailableAPIGroups = append(info.AvailableAPIGroups, g.Name)
	}

	// OpenShift detection via API groups
	openshiftGroups := []string{
		"route.openshift.io",
		"apps.openshift.io",
		"build.openshift.io",
		"image.openshift.io",
		"project.openshift.io",
	}
	openshiftCount := 0
	for _, g := range openshiftGroups {
		if groupNames[g] {
			openshiftCount++
		}
	}
	if openshiftCount >= 3 {
		info.Provider = ProviderOpenShift
		info.ProviderDisplayName = "Red Hat OpenShift"
		info.IsOpenShift = true
	}

	// Table-driven capability probes
	// Each probe checks whether any of its API groups is present and, if so,
	// sets the corresponding capability flag on ClusterInfo.
	for _, probe := range capabilityProbes {
		for _, g := range probe.groups {
			if groupNames[g] {
				probe.set(info)
				break
			}
		}
	}

	// Argo CD and Argo Rollouts share argoproj.io; tell them apart by kind.
	if groupNames["argoproj.io"] {
		info.HasArgoCD = false
		for _, r := range pd.discovery.Resources() {
			if r.Group != "argoproj.io" {
				continue
			}
			switch r.Name {
			case "applications":
				info.HasArgoCD = true
			case "rollouts":
				info.HasArgoRollouts = true
			}
		}
	}

	// AKS detection
	// AKS doesn't clearly mark the version string but has specific CRDs
	if groupNames["aadpodidentity.k8s.io"] || groupNames["azure.workload.identity"] {
		if info.Provider == ProviderGeneric {
			info.Provider = ProviderAKS
			info.ProviderDisplayName = "Azure Kubernetes Service"
		}
	}

	// Tanzu detection
	if groupNames["run.tanzu.vmware.com"] || groupNames["tanzuservicemesh.vmware.com"] {
		if info.Provider == ProviderGeneric {
			info.Provider = ProviderTanzu
			info.ProviderDisplayName = "VMware Tanzu"
		}
	}
}

// detectFromNodes examines node labels and node names for provider hints.
func (pd *ProviderDetector) detectFromNodes(ctx context.Context, info *ClusterInfo) {
	nodes, err := pd.client.CoreV1().Nodes().List(ctx, metav1.ListOptions{Limit: nodeListLimit})
	if err != nil {
		pd.logger.Warn().Err(err).Msg("Failed to list nodes for provider detection")
		return
	}

	info.NodeCount = len(nodes.Items)
	if nodes.RemainingItemCount != nil {
		info.NodeCount += int(*nodes.RemainingItemCount)
	}

	for _, node := range nodes.Items {
		labels := node.Labels
		name := strings.ToLower(node.Name)

		// EKS nodes have specific labels and name patterns.
		if _, ok := labels["eks.amazonaws.com/nodegroup"]; ok {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderEKS
				info.ProviderDisplayName = "Amazon EKS"
			}
		}
		if _, ok := labels["karpenter.sh/nodepool"]; ok {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderEKS
				info.ProviderDisplayName = "Amazon EKS"
			}
		}

		// GKE nodes have specific labels.
		if _, ok := labels["cloud.google.com/gke-nodepool"]; ok {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderGKE
				info.ProviderDisplayName = "Google Kubernetes Engine"
			}
		}

		// AKS nodes have specific labels.
		if _, ok := labels["kubernetes.azure.com/cluster"]; ok {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderAKS
				info.ProviderDisplayName = "Azure Kubernetes Service"
			}
		}
		if _, ok := labels["agentpool"]; ok {
			if _, azureOk := labels["kubernetes.azure.com/agentpool"]; azureOk {
				if info.Provider == ProviderGeneric {
					info.Provider = ProviderAKS
					info.ProviderDisplayName = "Azure Kubernetes Service"
				}
			}
		}

		// Minikube detection.
		if name == "minikube" || labels["minikube.k8s.io/name"] != "" {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderMinikube
				info.ProviderDisplayName = "Minikube"
			}
		}

		// Kind detection. Kind node names are like "kind-control-plane", "kind-worker".
		if strings.HasSuffix(name, "-control-plane") || strings.HasSuffix(name, "-worker") {
			if labels["io.x-k8s.kind.cluster"] != "" {
				if info.Provider == ProviderGeneric {
					info.Provider = ProviderKind
					info.ProviderDisplayName = "Kind"
				}
			}
		}

		// Docker Desktop detection.
		if name == "docker-desktop" {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderDockerDesktop
				info.ProviderDisplayName = "Docker Desktop"
			}
		}

		// Rancher detection.
		if labels["rke.cattle.io/machine"] != "" || labels["rke2.io/hostname"] != "" {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderRancher
				info.ProviderDisplayName = "Rancher"
			}
		}

		// ARO detection - Azure Red Hat OpenShift has Azure labels + OpenShift APIs.
		if info.IsOpenShift {
			if _, ok := labels["kubernetes.azure.com/cluster"]; ok {
				info.Provider = ProviderARO
				info.ProviderDisplayName = "Azure Red Hat OpenShift"
			}
		}

		// ROSA detection - Red Hat OpenShift on AWS has EKS-like labels + OpenShift APIs.
		if info.IsOpenShift {
			if _, ok := labels["eks.amazonaws.com/nodegroup"]; ok {
				info.Provider = ProviderROSA
				info.ProviderDisplayName = "Red Hat OpenShift on AWS"
			}
			if labels["node.kubernetes.io/instance-type"] != "" && strings.Contains(name, "rosa") {
				info.Provider = ProviderROSA
				info.ProviderDisplayName = "Red Hat OpenShift on AWS"
			}
		}

		// OKE detection - Oracle Container Engine nodes have OCI labels.
		if _, ok := labels["oke.oraclecloud.com/cluster.id"]; ok {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderOKE
				info.ProviderDisplayName = "Oracle Container Engine"
			}
		}
		if labels["oci.oraclecloud.com/fault-domain"] != "" {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderOKE
				info.ProviderDisplayName = "Oracle Container Engine"
			}
		}

		// DOKS detection - DigitalOcean nodes have specific labels.
		if _, ok := labels["doks.digitalocean.com/node-pool"]; ok {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderDOKS
				info.ProviderDisplayName = "DigitalOcean Kubernetes"
			}
		}

		// LKE detection - Linode Kubernetes Engine nodes.
		if _, ok := labels["lke.linode.com/pool-id"]; ok {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderLKE
				info.ProviderDisplayName = "Linode Kubernetes Engine"
			}
		}

		// Civo detection.
		if labels["kubernetes.civo.com/cluster-id"] != "" {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderCivo
				info.ProviderDisplayName = "Civo Kubernetes"
			}
		}

		// Vultr VKE detection.
		if labels["vke.vultr.com/node-pool"] != "" {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderVKE
				info.ProviderDisplayName = "Vultr Kubernetes Engine"
			}
		}

		// Scaleway detection.
		if labels["k8s.scaleway.com/cluster"] != "" {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderScaleway
				info.ProviderDisplayName = "Scaleway Kapsule"
			}
		}

		// k3d detection - k3s-in-Docker nodes have k3d labels.
		if labels["k3d.io/cluster"] != "" {
			info.Provider = ProviderK3d
			info.ProviderDisplayName = "k3d"
		}

		// OrbStack detection - macOS lightweight K8s.
		if name == "orbstack" || labels["orbstack.dev/os"] != "" {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderOrbStack
				info.ProviderDisplayName = "OrbStack"
			}
		}

		// Rancher Desktop detection.
		if labels["rancherdesktop.io"] != "" || strings.Contains(name, "rancher-desktop") {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderRancherDesktop
				info.ProviderDisplayName = "Rancher Desktop"
			}
		}

		// Podman Desktop detection - runs kind under the hood.
		if strings.Contains(name, "podman") || labels["io.podman.machine"] != "" {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderPodmanDesktop
				info.ProviderDisplayName = "Podman Desktop"
			}
		}

		// Colima detection - Lima-based Docker/K8s on macOS/Linux.
		if strings.Contains(name, "colima") || labels["colima.io/machine"] != "" {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderColima
				info.ProviderDisplayName = "Colima"
			}
		}

		// Talos detection from node labels (supplement version string detection).
		if labels["node.kubernetes.io/instance-type"] == "talos" || labels["talos.dev/version"] != "" {
			if info.Provider == ProviderGeneric {
				info.Provider = ProviderTalos
				info.ProviderDisplayName = "Talos Linux"
			}
		}
	}
}

// countNamespaces counts the total namespaces in the cluster.
func (pd *ProviderDetector) countNamespaces(ctx context.Context, info *ClusterInfo) {
	nsList, err := pd.client.CoreV1().Namespaces().List(ctx, metav1.ListOptions{Limit: 1})
	if err != nil {
		pd.logger.Warn().Err(err).Msg("Failed to count namespaces")
		return
	}
	info.NamespaceCount = len(nsList.Items)
	if nsList.RemainingItemCount != nil {
		info.NamespaceCount += int(*nsList.RemainingItemCount)
	}
}

// clusterVersionDesired is used to unmarshal the OpenShift ClusterVersion
// response just enough to extract the desired version string.
type clusterVersionDesired struct {
	Status struct {
		Desired struct {
			Version string `json:"version"`
		} `json:"desired"`
	} `json:"status"`
}

// detectOpenShiftVersion queries the OpenShift version API if available.
func (pd *ProviderDetector) detectOpenShiftVersion(ctx context.Context, info *ClusterInfo) {
	// Try to get the ClusterVersion resource (OpenShift 4.x).
	// On OpenShift, we can query the config.openshift.io/v1/clusterversions/version resource.
	// Since we may not have the typed client, use the raw REST client.
	body, err := pd.client.Discovery().RESTClient().
		Get().
		AbsPath("/apis/config.openshift.io/v1/clusterversions/version").
		DoRaw(ctx)
	if err != nil {
		pd.logger.Debug().Err(err).Msg("Could not query OpenShift ClusterVersion - using version string heuristics")
		return
	}

	// Unmarshal into a typed struct instead of fragile string manipulation.
	var cv clusterVersionDesired
	if err := json.Unmarshal(body, &cv); err != nil {
		pd.logger.Debug().Err(err).Msg("Failed to unmarshal ClusterVersion response")
		return
	}
	if cv.Status.Desired.Version != "" {
		info.OpenShiftVersion = cv.Status.Desired.Version
		info.ProviderDisplayName = fmt.Sprintf("Red Hat OpenShift %s", info.OpenShiftVersion)
	}
}
