// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package inventory

import "time"

// ClusterInventory is a cluster's installed software inventory, as drift
// scans compare it.
type ClusterInventory struct {
	// ContextName is the kubeconfig context name.
	ContextName string `json:"contextName"`

	// KubernetesVersion is the server version string.
	KubernetesVersion string `json:"kubernetesVersion"`

	// Platform is the K8s platform string (e.g. "linux/amd64").
	Platform string `json:"platform,omitempty"`

	// Provider is the detected cluster provider.
	Provider string `json:"provider,omitempty"`

	// NodeCount is the number of nodes in the cluster.
	NodeCount int `json:"nodeCount"`

	// ScannedAt is when this inventory was collected.
	ScannedAt time.Time `json:"scannedAt"`

	// Operators lists OLM-managed operators.
	Operators []InstalledOperator `json:"operators,omitempty"`

	// HelmReleases lists Helm releases.
	HelmReleases []HelmRelease `json:"helmReleases,omitempty"`

	// Unread says, by part (PartHelm, PartCRDs, PartOperators, PartGitOps),
	// why that part couldn't be read, as when KubeGlass may not list
	// Secrets or CRDs there. The part is then unknown, not empty, and drift
	// detection leaves it out for this cluster.
	Unread map[string]string `json:"unread,omitempty"`

	// CRDs lists installed Custom Resource Definitions.
	CRDs []InstalledCRD `json:"crds,omitempty"`

	// GitOpsApps lists ArgoCD and Flux applications.
	GitOpsApps []GitOpsApp `json:"gitOpsApps,omitempty"`

	// Addons lists detected ecosystem add-ons.
	Addons []DetectedAddon `json:"addons,omitempty"`
}

// The parts of an inventory a sub-scan reads, as Unread names them.
const (
	PartHelm      = "helm"
	PartCRDs      = "crds"
	PartOperators = "operators"
	PartGitOps    = "gitops"
)

// InstalledOperator represents an OLM-managed operator.
type InstalledOperator struct {
	Name      string `json:"name"`
	Version   string `json:"version,omitempty"`
	Namespace string `json:"namespace,omitempty"`
	Source    string `json:"source,omitempty"`
	Health    string `json:"health,omitempty"`
}

// HelmRelease represents a Helm release discovered from secrets.
type HelmRelease struct {
	Name         string `json:"name"`
	Namespace    string `json:"namespace"`
	Chart        string `json:"chart"`
	ChartVersion string `json:"chartVersion,omitempty"`
	AppVersion   string `json:"appVersion,omitempty"`
	Status       string `json:"status"`
	ValuesHash   string `json:"valuesHash,omitempty"`
}

// InstalledCRD represents a Custom Resource Definition.
type InstalledCRD struct {
	Group         string   `json:"group"`
	Kind          string   `json:"kind"`
	Versions      []string `json:"versions,omitempty"`
	StoredVersion string   `json:"storedVersion,omitempty"`
	Scope         string   `json:"scope"`
}

// GitOpsApp represents an ArgoCD Application or Flux Kustomization/HelmRelease.
type GitOpsApp struct {
	Name           string `json:"name"`
	Namespace      string `json:"namespace,omitempty"`
	Type           string `json:"type"` // "ArgoCD" or "Flux"
	SyncStatus     string `json:"syncStatus"`
	HealthStatus   string `json:"healthStatus"`
	RepoURL        string `json:"repoURL,omitempty"`
	TargetRevision string `json:"targetRevision,omitempty"`
	ActualRevision string `json:"actualRevision,omitempty"`
}

// DetectedAddon represents an ecosystem add-on detected via capability probes.
type DetectedAddon struct {
	Name            string `json:"name"`
	Version         string `json:"version,omitempty"`
	Namespace       string `json:"namespace,omitempty"`
	DetectionMethod string `json:"detectionMethod,omitempty"`
}
