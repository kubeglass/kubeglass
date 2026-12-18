// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package healthscan

import (
	"time"

	"k8s.io/apimachinery/pkg/labels"
)

// Severity levels for scan findings.

// Severity classifies the importance of a health scan finding.
type Severity string

// Finding severities, most urgent first.
const (
	SeverityCritical Severity = "critical"
	SeverityWarning  Severity = "warning"
	SeverityInfo     Severity = "info"
)

// Finding - a single issue discovered by a check.

// Finding represents a single best-practice violation or issue found during
// a cluster health scan. Each finding includes the affected resource, a
// human-readable message, the severity, and a suggested remediation.
type Finding struct {
	// Severity of the issue: "critical", "warning", or "info".
	Severity Severity `json:"severity"`

	// Category groups related findings (e.g., "pods", "security", "networking").
	Category string `json:"category"`

	// Rule is a short identifier for the check that produced this finding
	// (e.g., "POD-001", "SEC-003"). Useful for filtering and documentation.
	Rule string `json:"rule"`

	// Message is a human-readable description of the issue, in English.
	Message string `json:"message"`

	// Params are the values in Message (container, pod, name, namespace,
	// replicas, phase, image, annotation), which the UI puts into its own
	// words for the rule.
	Params map[string]string `json:"params,omitempty"`

	// Resource identifies the affected Kubernetes resource.
	Resource ResourceRef `json:"resource"`

	// Remediation is a suggested action to fix the issue.
	Remediation string `json:"remediation"`
}

// ResourceRef identifies a Kubernetes resource.
type ResourceRef struct {
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	Namespace string `json:"namespace,omitempty"`
}

// ScanResult - the complete output of a health scan.

// ScanResult is the complete output of a cluster health scan.
type ScanResult struct {
	// Summary counts findings by severity.
	Summary ScanSummary `json:"summary"`

	// Score is a 0-100 health score (100 = no issues).
	Score int `json:"score"`

	// Grade is a letter grade: A (90-100), B (80-89), C (70-79), D (60-69), F (<60).
	Grade string `json:"grade"`

	// Findings contains all issues found, ordered by severity (critical first).
	Findings []Finding `json:"findings"`

	// ScannedAt is the time the scan completed.
	ScannedAt time.Time `json:"scannedAt"`

	// Duration is how long the scan took.
	DurationMs int64 `json:"durationMs"`

	// Scope indicates what was scanned (e.g., "namespace:default", "cluster").
	Scope string `json:"scope"`

	// ResourceCounts shows how many resources were evaluated per type.
	ResourceCounts map[string]int `json:"resourceCounts"`

	// CategorySummaries breaks down findings by category.
	CategorySummaries map[string]CategorySummary `json:"categorySummaries"`

	// Namespaces lists the namespaces read one by one, when namespaces were
	// asked for or the identity may not list cluster-wide. Empty when every
	// kind was read across the cluster.
	Namespaces []string `json:"namespaces,omitempty"`

	// SkippedNamespaces are namespaces the identity may not list pods in.
	// The scan says nothing about them.
	SkippedNamespaces []string `json:"skippedNamespaces"`

	// Unavailable lists the other kinds the identity may not list: across
	// the cluster (no namespace) or in one of the namespaces scanned.
	Unavailable []ResourceScope `json:"unavailable"`
}

// ResourceScope names a kind (its plural resource), in a namespace or, with
// none, across the cluster.
type ResourceScope struct {
	Resource  string `json:"resource"`
	Namespace string `json:"namespace,omitempty"`
}

// ScanSummary counts findings by severity.
type ScanSummary struct {
	Critical int `json:"critical"`
	Warning  int `json:"warning"`
	Info     int `json:"info"`
	Total    int `json:"total"`
	Passed   int `json:"passed"` // number of checks that passed
}

// CategorySummary shows the finding breakdown for a single category.
type CategorySummary struct {
	Critical int    `json:"critical"`
	Warning  int    `json:"warning"`
	Info     int    `json:"info"`
	Score    int    `json:"score"`
	Grade    string `json:"grade"`
}

// ScanOptions - configures what the scanner checks.

// ScanOptions controls the scope and behavior of a health scan.
type ScanOptions struct {
	// Namespaces limits the scan to specific namespaces. Empty means all.
	Namespaces []string `json:"namespaces,omitempty"`

	// Categories limits which categories to check. Empty means all.
	Categories []string `json:"categories,omitempty"`

	// IncludeSystem includes kube-system and other system namespaces.
	IncludeSystem bool `json:"includeSystem,omitempty"`
}

// ClusterSnapshot - in-memory snapshot of cluster state for checks.

// ClusterSnapshot holds a point-in-time snapshot of cluster resources used
// by the scanner checks. This avoids repeated API calls during the scan.
type ClusterSnapshot struct {
	Pods         []PodInfo
	Deployments  []DeploymentInfo
	StatefulSets []StatefulSetInfo
	DaemonSets   []DaemonSetInfo
	Jobs         []JobInfo
	Services     []ServiceInfo
	Ingresses    []IngressInfo
	PVCs         []PVCInfo
	PVs          []PVInfo
	ConfigMaps   []ConfigMapRef
	Secrets      []SecretRef
	// Uses holds the ConfigMaps and Secrets something refers to (see
	// configUse): a pod, a workload's pod template or an Ingress's TLS.
	Uses  map[string]bool
	Nodes []NodeInfo
	PDBs  []PDBInfo
}

// PodInfo captures relevant pod data for scanning.
type PodInfo struct {
	Name       string
	Namespace  string
	Phase      string
	Conditions []PodCondition
	Containers []ContainerInfo
	NodeName   string
	// OwnerKind is the kind of the controller (Deployment, StatefulSet, etc.).
	OwnerKind string
	OwnerName string
	// Labels from the pod metadata.
	Labels map[string]string
	// Annotations from the pod metadata.
	Annotations map[string]string
	// ServiceAccount is the service account name used by the pod.
	ServiceAccount string
}

// PodCondition is a simplified pod condition.
type PodCondition struct {
	Type   string
	Status string
}

// ContainerInfo captures container-level data for scanning.
type ContainerInfo struct {
	Name           string
	Image          string
	Ready          bool
	RestartCount   int32
	State          string // "running", "waiting", "terminated"
	WaitingReason  string
	HasLiveness    bool
	HasReadiness   bool
	HasStartup     bool
	CPURequest     int64 // millicores
	CPULimit       int64
	MemoryRequest  int64 // bytes
	MemoryLimit    int64
	RunAsRoot      bool // neither runAsNonRoot nor a runAsUser other than 0, the container's over the pod's
	Privileged     bool
	ReadOnlyRootFS bool
	HasSecContext  bool
	HostNetwork    bool
	// EnvVarNames is the list of environment variable names (not values) for pattern checks.
	EnvVarNames []string
	// IsInit is an init container, which runs before the others; Sidecar
	// one with restartPolicy Always, which then runs beside them.
	IsInit  bool
	Sidecar bool
}

// DeploymentInfo captures deployment data for scanning.
type DeploymentInfo struct {
	Name              string
	Namespace         string
	Replicas          int32
	ReadyReplicas     int32
	AvailableReplicas int32
	MatchLabels       map[string]string
	// PodLabels are its pod template's labels; MatchLabels stand in for
	// them when they aren't known.
	PodLabels map[string]string
}

// StatefulSetInfo captures statefulset data for scanning.
type StatefulSetInfo struct {
	Name          string
	Namespace     string
	Replicas      int32
	ReadyReplicas int32
}

// DaemonSetInfo captures daemonset data for scanning.
type DaemonSetInfo struct {
	Name             string
	Namespace        string
	DesiredScheduled int32
	Ready            int32
	Unavailable      int32
}

// JobInfo captures job data for scanning.
type JobInfo struct {
	Name      string
	Namespace string
	Failed    int32
	Succeeded int32
	Active    int32
	Complete  bool
}

// ServiceInfo captures service data for scanning.
type ServiceInfo struct {
	Name        string
	Namespace   string
	Type        string
	ClusterIP   string
	ExternalIPs []string
	Selector    map[string]string
}

// IngressInfo captures ingress data for scanning.
type IngressInfo struct {
	Name      string
	Namespace string
	Backends  []IngressBackend
}

// IngressBackend references a service from an ingress rule.
type IngressBackend struct {
	ServiceName string
	ServicePort string
}

// PVCInfo captures PVC data for scanning.
type PVCInfo struct {
	Name       string
	Namespace  string
	Phase      string // Bound, Pending, Lost
	VolumeName string
}

// PVInfo captures PV data for scanning.
type PVInfo struct {
	Name  string
	Phase string // Available, Bound, Released, Failed
}

// ConfigMapRef identifies a ConfigMap.
type ConfigMapRef struct {
	Name      string
	Namespace string
	// Owned is set when another object owns it and so manages its life.
	Owned bool
}

// SecretRef identifies a Secret.
type SecretRef struct {
	Name      string
	Namespace string
	Type      string
	// Owned is set when another object owns it and so manages its life.
	Owned bool
}

// configUse keys ClusterSnapshot.Uses: kind is "ConfigMap" or "Secret".
func configUse(kind, namespace, name string) string {
	return kind + "/" + namespace + "/" + name
}

// NodeInfo captures node data for scanning.
type NodeInfo struct {
	Name       string
	Ready      bool
	Conditions []NodeCondition
}

// NodeCondition is a simplified node condition.
type NodeCondition struct {
	Type   string
	Status string
}

// PDBInfo captures PDB data for scanning.
type PDBInfo struct {
	Name        string
	Namespace   string
	MatchLabels map[string]string
	// Selector is its whole selector, expressions too. When it is nil,
	// MatchLabels are the selector, and an empty one selects nothing.
	Selector labels.Selector
}
