// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/kubeglass/kubeglass/internal/graph"
)

// classifyClusterHealth tests (fleet_handlers.go)

func TestClassifyClusterHealth(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name string
		ch   ClusterHealth
		want string
	}{
		{"all_healthy", ClusterHealth{NodeCount: 3, ReadyNodeCount: 3, PodCount: 10, WarningCount: 0}, "healthy"},
		{"some_nodes_not_ready", ClusterHealth{NodeCount: 3, ReadyNodeCount: 2, PodCount: 10, WarningCount: 0}, "warning"},
		{"many_warnings", ClusterHealth{NodeCount: 3, ReadyNodeCount: 3, PodCount: 10, WarningCount: 3}, "critical"},
		{"most_nodes_down", ClusterHealth{NodeCount: 4, ReadyNodeCount: 1, PodCount: 10, WarningCount: 0}, "critical"},
		{"zero_nodes", ClusterHealth{NodeCount: 0, ReadyNodeCount: 0, PodCount: 0, WarningCount: 0}, "healthy"},
		{"zero_pods_warnings", ClusterHealth{NodeCount: 2, ReadyNodeCount: 2, PodCount: 0, WarningCount: 1}, "warning"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := classifyClusterHealth(tc.ch)
			if got != tc.want {
				t.Errorf("classifyClusterHealth(%+v) = %q, want %q", tc.ch, got, tc.want)
			}
		})
	}
}

// isNodeReady tests (fleet_handlers.go)

func TestIsNodeReady(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name string
		node *corev1.Node
		want bool
	}{
		{"ready", &corev1.Node{Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionTrue}}}}, true},
		{"not_ready", &corev1.Node{Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionFalse}}}}, false},
		{"unknown", &corev1.Node{Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionUnknown}}}}, false},
		{"no_conditions", &corev1.Node{}, false},
		{"other_condition_only", &corev1.Node{Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeDiskPressure, Status: corev1.ConditionFalse}}}}, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := isNodeReady(tc.node)
			if got != tc.want {
				t.Errorf("isNodeReady() = %v, want %v", got, tc.want)
			}
		})
	}
}

// statusPriority tests (fleet_handlers.go)

func TestStatusPriority(t *testing.T) {
	t.Parallel()
	tests := []struct {
		status string
		want   int
	}{
		{"unreachable", 4},
		{"critical", 3},
		{"warning", 2},
		{"healthy", 1},
		{"unknown", 0},
		{"", 0},
	}
	for _, tc := range tests {
		t.Run(tc.status, func(t *testing.T) {
			t.Parallel()
			got := statusPriority(tc.status)
			if got != tc.want {
				t.Errorf("statusPriority(%q) = %d, want %d", tc.status, got, tc.want)
			}
		})
	}
}

// detectRegion tests (fleet_handlers.go)

func TestDetectRegion(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name       string
		context    string
		serverURL  string
		wantRegion string
	}{
		{"aws_eks_url", "my-cluster", "https://ABC123.gr7.us-east-2.eks.amazonaws.com", "us-east-2"},
		{"aws_arn", "arn:aws:eks:us-west-2:123456:cluster/my-cluster", "", "us-west-2"},
		{"gke_context", "gke_my-project_us-central1-a_my-cluster", "", "us-central1"},
		{"azure_url", "my-aks", "https://my-aks-dns-abc123.eastus.azmk8s.io:443", "eastus"},
		{"context_name_region", "prod-us-east-1-cluster", "", "us-east-1"},
		{"no_region", "local-cluster", "https://localhost:6443", ""},
		{"empty", "", "", ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := detectRegion(tc.context, tc.serverURL)
			if got != tc.wantRegion {
				t.Errorf("detectRegion(%q, %q) = %q, want %q", tc.context, tc.serverURL, got, tc.wantRegion)
			}
		})
	}
}

// detectProviderFromContext tests (fleet_handlers.go)

func TestDetectProviderFromContext(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name      string
		context   string
		serverURL string
		want      string
	}{
		{"eks_url", "my-cluster", "https://ABC.eks.amazonaws.com", "eks"},
		{"eks_arn", "arn:aws:eks:us-west-2:123:cluster/x", "", "eks"},
		{"gke_context", "gke_project_zone_cluster", "", "gke"},
		{"gke_url", "x", "https://x.gke.goog", "gke"},
		{"aks_url", "x", "https://x.azmk8s.io", "aks"},
		{"aks_prefix", "aks-my-cluster", "", "aks"},
		{"kind", "kind-kubeglass", "", "kind"},
		{"minikube", "minikube", "", "minikube"},
		{"k3s", "k3s-default", "", "k3s"},
		{"unknown", "my-cluster", "https://api.example.com", ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := detectProviderFromContext(tc.context, tc.serverURL)
			if got != tc.want {
				t.Errorf("detectProviderFromContext(%q, %q) = %q, want %q", tc.context, tc.serverURL, got, tc.want)
			}
		})
	}
}

// nodeID tests (fleet_handlers.go)

func TestNodeID(t *testing.T) {
	t.Parallel()
	got := nodeID("Deployment", "default", "nginx")
	if got == "" {
		t.Error("nodeID returned empty string")
	}
}

// podStatus tests (fleet_handlers.go)

func TestPodStatus(t *testing.T) {
	t.Parallel()
	tests := []struct {
		phase corev1.PodPhase
		ready bool
		want  string
	}{
		{corev1.PodRunning, true, "running"},
		{corev1.PodRunning, false, "warning"},
		{corev1.PodPending, true, "pending"},
		{corev1.PodSucceeded, true, "succeeded"},
		{corev1.PodFailed, true, "failed"},
		{corev1.PodUnknown, true, "unknown"},
	}
	for _, tc := range tests {
		t.Run(string(tc.phase), func(t *testing.T) {
			t.Parallel()
			pod := &corev1.Pod{Status: corev1.PodStatus{Phase: tc.phase}}
			if tc.ready && tc.phase == corev1.PodRunning {
				pod.Status.ContainerStatuses = []corev1.ContainerStatus{{Ready: true}}
			} else if !tc.ready && tc.phase == corev1.PodRunning {
				pod.Status.ContainerStatuses = []corev1.ContainerStatus{{Ready: false}}
			}
			got := podStatus(pod)
			if got != tc.want {
				t.Errorf("podStatus(%v) = %q, want %q", tc.phase, got, tc.want)
			}
		})
	}
}

// setVolumeAnnotations tests (fleet_handlers.go)

func TestSetVolumeAnnotations(t *testing.T) {
	t.Parallel()
	obj := &unstructured.Unstructured{Object: map[string]interface{}{"kind": "Pod"}}
	vols := []corev1.Volume{
		{Name: "cfg", VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{LocalObjectReference: corev1.LocalObjectReference{Name: "my-cm"}}}},
		{Name: "sec", VolumeSource: corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{SecretName: "my-secret"}}},
		{Name: "pvc", VolumeSource: corev1.VolumeSource{PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{ClaimName: "my-pvc"}}},
	}
	setVolumeAnnotations(obj, vols)

	ann := obj.GetAnnotations()
	if ann["kubeglass.io/volume-configmaps"] != "my-cm" {
		t.Errorf("expected configmaps annotation, got %v", ann)
	}
	if ann["kubeglass.io/volume-secrets"] != "my-secret" {
		t.Errorf("expected secrets annotation, got %v", ann)
	}
	if ann["kubeglass.io/volume-pvcs"] != "my-pvc" {
		t.Errorf("expected pvcs annotation, got %v", ann)
	}
}

func TestSetVolumeAnnotations_Empty(t *testing.T) {
	t.Parallel()
	obj := &unstructured.Unstructured{Object: map[string]interface{}{"kind": "Pod"}}
	setVolumeAnnotations(obj, nil)
	ann := obj.GetAnnotations()
	if len(ann) > 0 {
		t.Errorf("expected no annotations for nil volumes, got %v", ann)
	}
}

// setMatchLabels / getMatchLabels tests (fleet_handlers.go)

func TestSetGetMatchLabels(t *testing.T) {
	t.Parallel()
	obj := &unstructured.Unstructured{Object: map[string]interface{}{}}
	labels := map[string]string{"app": "nginx", "tier": "frontend"}
	setMatchLabels(obj, labels)
	got := getMatchLabels(obj)
	if got["app"] != "nginx" || got["tier"] != "frontend" {
		t.Errorf("getMatchLabels after setMatchLabels = %v, want %v", got, labels)
	}
}

func TestGetMatchLabels_Nil(t *testing.T) {
	t.Parallel()
	obj := &unstructured.Unstructured{Object: map[string]interface{}{}}
	got := getMatchLabels(obj)
	if got != nil {
		t.Errorf("expected nil match labels, got %v", got)
	}
}

// matchKnownRegion tests (fleet_handlers.go)

func TestMatchKnownRegion(t *testing.T) {
	t.Parallel()
	tests := []struct {
		input string
		want  string
	}{
		{"prod-us-east-1-cluster", "us-east-1"},
		{"eu-west-2-staging", "eu-west-2"},
		{"local-dev", ""},
		{"ap-southeast-1-prod", "ap-southeast-1"},
		{"eastus-aks", "eastus"},
	}
	for _, tc := range tests {
		t.Run(tc.input, func(t *testing.T) {
			t.Parallel()
			got := matchKnownRegion(tc.input)
			if got != tc.want {
				t.Errorf("matchKnownRegion(%q) = %q, want %q", tc.input, got, tc.want)
			}
		})
	}
}

// isDaemonSetPod tests (cluster_handlers.go)

func TestIsDaemonSetPod(t *testing.T) {
	t.Parallel()
	ds := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{OwnerReferences: []metav1.OwnerReference{{Kind: "DaemonSet", Name: "fluentd"}}}}
	nods := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{OwnerReferences: []metav1.OwnerReference{{Kind: "ReplicaSet", Name: "nginx-abc"}}}}
	empty := &corev1.Pod{}

	if !isDaemonSetPod(ds) {
		t.Error("expected true for DaemonSet-owned pod")
	}
	if isDaemonSetPod(nods) {
		t.Error("expected false for ReplicaSet-owned pod")
	}
	if isDaemonSetPod(empty) {
		t.Error("expected false for pod without owner refs")
	}
}

// int64Ptr tests (cluster_handlers.go)

func TestInt64Ptr(t *testing.T) {
	t.Parallel()
	p := int64Ptr(42)
	if p == nil || *p != 42 {
		t.Errorf("int64Ptr(42) = %v, want *42", p)
	}
}

// validateContainerImage tests (cluster_handlers.go)

func TestValidateContainerImage(t *testing.T) {
	t.Parallel()
	tests := []struct {
		image   string
		wantErr bool
	}{
		{"nginx:latest", false},
		{"docker.io/library/nginx:1.25", false},
		{"gcr.io/my-project/app:v1.0.0", false},
		{"", true},
		{string(make([]byte, 256)), true},
	}
	for _, tc := range tests {
		t.Run(tc.image, func(t *testing.T) {
			t.Parallel()
			err := validateContainerImage(tc.image)
			if (err != nil) != tc.wantErr {
				t.Errorf("validateContainerImage(%q) error = %v, wantErr %v", tc.image, err, tc.wantErr)
			}
		})
	}
}

// validateNodeName tests (cluster_handlers.go)

func TestValidateNodeName(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name    string
		wantErr bool
	}{
		{"node-1", false},
		{"ip-10-0-0-1.ec2.internal", false},
		{"10.0.0.0/24", true},
		{"", true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := validateNodeName(tc.name)
			if (err != nil) != tc.wantErr {
				t.Errorf("validateNodeName(%q) error = %v, wantErr %v", tc.name, err, tc.wantErr)
			}
		})
	}
}

// validateTaintKey tests (node_handlers.go)

func TestValidateTaintKey(t *testing.T) {
	t.Parallel()
	tests := []struct {
		key     string
		wantErr bool
	}{
		{"node.kubernetes.io/not-ready", false},
		{"dedicated", false},
		{"gpu-type", false},
		{"", true},
		{string(make([]byte, 254)), true},
	}
	for _, tc := range tests {
		t.Run(tc.key, func(t *testing.T) {
			t.Parallel()
			err := validateTaintKey(tc.key)
			if (err != nil) != tc.wantErr {
				t.Errorf("validateTaintKey(%q) error = %v, wantErr %v", tc.key, err, tc.wantErr)
			}
		})
	}
}

// validateTaintEffect tests (node_handlers.go)

func TestValidateTaintEffect(t *testing.T) {
	t.Parallel()
	tests := []struct {
		effect  string
		wantErr bool
	}{
		{"NoSchedule", false},
		{"PreferNoSchedule", false},
		{"NoExecute", false},
		{"Invalid", true},
		{"", true},
	}
	for _, tc := range tests {
		t.Run(tc.effect, func(t *testing.T) {
			t.Parallel()
			_, err := validateTaintEffect(tc.effect)
			if (err != nil) != tc.wantErr {
				t.Errorf("validateTaintEffect(%q) error = %v, wantErr %v", tc.effect, err, tc.wantErr)
			}
		})
	}
}

// validateHelmReleaseName tests (helm_handlers.go)

func TestValidateHelmReleaseName(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name    string
		wantErr bool
	}{
		{"nginx", false},
		{"my-release", false},
		{"my.release.1", false},
		{"", true},
		{string(make([]byte, 54)), true},
		{"UPPERCASE", true},
		{"-leading-hyphen", true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := validateHelmReleaseName(tc.name)
			if (err != nil) != tc.wantErr {
				t.Errorf("validateHelmReleaseName(%q) error = %v, wantErr %v", tc.name, err, tc.wantErr)
			}
		})
	}
}

// validateChartName tests (helm_sdk_handlers.go)

func TestValidateChartName(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name    string
		wantErr bool
	}{
		{"nginx", false},
		{"bitnami/nginx", false},
		{"my-chart", false},
		{"", true},
		{string(make([]byte, 129)), true},
		{"../traversal", true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := validateChartName(tc.name)
			if (err != nil) != tc.wantErr {
				t.Errorf("validateChartName(%q) error = %v, wantErr %v", tc.name, err, tc.wantErr)
			}
		})
	}
}

// validateRepoName tests (helm_sdk_handlers.go)

func TestValidateRepoName(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name    string
		wantErr bool
	}{
		{"bitnami", false},
		{"my-repo", false},
		{"repo123", false},
		{"", true},
		{string(make([]byte, 64)), true},
		{"UPPERCASE", true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := validateRepoName(tc.name)
			if (err != nil) != tc.wantErr {
				t.Errorf("validateRepoName(%q) error = %v, wantErr %v", tc.name, err, tc.wantErr)
			}
		})
	}
}

// validateDynamicPathVars, redactUnstructuredSecret, isSecretResource
// are tested in validation_test.go

// resourceToKind tests (xray_handlers.go)

func TestResourceToKind(t *testing.T) {
	t.Parallel()
	tests := []struct {
		resource string
		want     string
	}{
		{"pods", "Pod"},
		{"deployments", "Deployment"},
		{"statefulsets", "StatefulSet"},
		{"daemonsets", "DaemonSet"},
		{"services", "Service"},
		{"ingresses", "Ingress"},
		{"replicasets", "ReplicaSet"},
		{"persistentvolumeclaims", "PersistentVolumeClaim"},
		{"pvc", "PersistentVolumeClaim"},
		{"nodes", "Node"},
		{"configmaps", "ConfigMap"},
		{"secrets", "Secret"},
		{"unknown", "Unknown"},
		{"", ""},
	}
	for _, tc := range tests {
		t.Run(tc.resource, func(t *testing.T) {
			t.Parallel()
			got := resourceToKind(tc.resource)
			if got != tc.want {
				t.Errorf("resourceToKind(%q) = %q, want %q", tc.resource, got, tc.want)
			}
		})
	}
}

// graph.OwnedBy, as xray_handlers.go uses it

func TestIsOwnedBy(t *testing.T) {
	t.Parallel()
	refs := []metav1.OwnerReference{
		{Kind: "ReplicaSet", Name: "nginx-abc"},
		{Kind: "Deployment", Name: "nginx"},
	}
	if !graph.OwnedBy(refs, "Deployment", "nginx") {
		t.Error("expected true for matching owner ref")
	}
	if graph.OwnedBy(refs, "StatefulSet", "redis") {
		t.Error("expected false for non-matching owner ref")
	}
	if graph.OwnedBy(nil, "Deployment", "nginx") {
		t.Error("expected false for nil refs")
	}
}

// findLeafByKindName tests (xray_handlers.go)

func TestFindLeafByKindName(t *testing.T) {
	t.Parallel()
	tree := &XrayNode{
		Kind: "Deployment",
		Name: "nginx",
		Children: []XrayNode{
			{Kind: "ReplicaSet", Name: "nginx-abc", Children: []XrayNode{
				{Kind: "Pod", Name: "nginx-abc-123"},
			}},
		},
	}
	found := findLeafByKindName(tree, "Pod", "nginx-abc-123")
	if found == nil {
		t.Fatal("expected to find Pod")
	}
	notFound := findLeafByKindName(tree, "Pod", "nonexistent")
	if notFound != nil {
		t.Error("expected nil for non-existent pod")
	}
}

// podPhaseToStatus / pvcPhaseToStatus / pvPhaseToStatus tests (xray_handlers.go)

func TestPodPhaseToStatus(t *testing.T) {
	t.Parallel()
	tests := []struct {
		phase string
		want  string
	}{
		{"Running", "ok"},
		{"Succeeded", "ok"},
		{"Pending", "warning"},
		{"Failed", "error"},
		{"Unknown", "unknown"},
	}
	for _, tc := range tests {
		t.Run(tc.phase, func(t *testing.T) {
			t.Parallel()
			if got := podPhaseToStatus(tc.phase); got != tc.want {
				t.Errorf("podPhaseToStatus(%q) = %q, want %q", tc.phase, got, tc.want)
			}
		})
	}
}

func TestPvcPhaseToStatus(t *testing.T) {
	t.Parallel()
	if pvcPhaseToStatus("Bound") != "ok" {
		t.Error("Bound should be ok")
	}
	if pvcPhaseToStatus("Pending") != "warning" {
		t.Error("Pending should be warning")
	}
	if pvcPhaseToStatus("Lost") != "error" {
		t.Error("unknown should be error")
	}
}

func TestPvPhaseToStatus(t *testing.T) {
	t.Parallel()
	if pvPhaseToStatus("Bound") != "ok" {
		t.Error("Bound should be ok")
	}
	if pvPhaseToStatus("Available") != "ok" {
		t.Error("Available should be ok")
	}
	if pvPhaseToStatus("Released") != "warning" {
		t.Error("Released should be warning")
	}
	if pvPhaseToStatus("Failed") != "error" {
		t.Error("Failed should be error")
	}
}
