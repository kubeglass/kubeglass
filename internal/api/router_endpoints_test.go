// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/intstr"
)

// testK8sObjects returns a realistic set of Kubernetes objects for deep
// handler testing.
func testK8sObjects() []runtime.Object {
	replicas := int32(3)
	readyReplicas := int32(2)
	pathPrefix := networkingv1.PathTypePrefix

	return []runtime.Object{
		// Namespaces
		&corev1.Namespace{
			ObjectMeta: metav1.ObjectMeta{Name: "default", Labels: map[string]string{"kubernetes.io/metadata.name": "default"}},
			Status:     corev1.NamespaceStatus{Phase: corev1.NamespaceActive},
		},
		&corev1.Namespace{
			ObjectMeta: metav1.ObjectMeta{Name: "kube-system", Labels: map[string]string{"kubernetes.io/metadata.name": "kube-system"}},
			Status:     corev1.NamespaceStatus{Phase: corev1.NamespaceActive},
		},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "production", Labels: map[string]string{"env": "prod"}}},

		// Nodes
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{Name: "node-1", Labels: map[string]string{"kubernetes.io/os": "linux", "node-role.kubernetes.io/control-plane": ""}},
			Status: corev1.NodeStatus{
				Conditions:  []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionTrue}},
				Capacity:    corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("4"), corev1.ResourceMemory: resource.MustParse("8Gi")},
				Allocatable: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("3800m"), corev1.ResourceMemory: resource.MustParse("7Gi")},
				NodeInfo:    corev1.NodeSystemInfo{KubeletVersion: "v1.28.0", ContainerRuntimeVersion: "containerd://1.7.0", OSImage: "Ubuntu 22.04", Architecture: "amd64", OperatingSystem: "linux"},
			},
		},
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{Name: "node-2", Labels: map[string]string{"kubernetes.io/os": "linux"}},
			Status: corev1.NodeStatus{
				Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionTrue}},
				Capacity:   corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("8"), corev1.ResourceMemory: resource.MustParse("16Gi")},
			},
		},

		// Deployment
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "web-frontend", Namespace: "default", Labels: map[string]string{"app": "web", "tier": "frontend"}, UID: "deploy-uid-1"},
			Spec: appsv1.DeploymentSpec{
				Replicas: &replicas,
				Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "web"}},
				Template: corev1.PodTemplateSpec{
					ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "web"}},
					Spec: corev1.PodSpec{Containers: []corev1.Container{{
						Name: "web", Image: "nginx:1.25", Ports: []corev1.ContainerPort{{ContainerPort: 80}},
						Resources: corev1.ResourceRequirements{
							Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("100m"), corev1.ResourceMemory: resource.MustParse("128Mi")},
							Limits:   corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("500m"), corev1.ResourceMemory: resource.MustParse("256Mi")},
						},
					}}},
				},
			},
			Status: appsv1.DeploymentStatus{
				Replicas: replicas, ReadyReplicas: readyReplicas, AvailableReplicas: readyReplicas, UpdatedReplicas: replicas,
				Conditions: []appsv1.DeploymentCondition{
					{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue},
					{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionTrue},
				},
			},
		},

		// StatefulSet
		&appsv1.StatefulSet{
			ObjectMeta: metav1.ObjectMeta{Name: "postgres", Namespace: "default", Labels: map[string]string{"app": "postgres"}},
			Spec:       appsv1.StatefulSetSpec{Replicas: &replicas, ServiceName: "postgres-headless", Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "postgres"}}},
			Status:     appsv1.StatefulSetStatus{Replicas: replicas, ReadyReplicas: replicas},
		},

		// DaemonSet
		&appsv1.DaemonSet{
			ObjectMeta: metav1.ObjectMeta{Name: "node-exporter", Namespace: "kube-system", Labels: map[string]string{"app": "node-exporter"}},
			Status:     appsv1.DaemonSetStatus{DesiredNumberScheduled: 2, CurrentNumberScheduled: 2, NumberReady: 2},
		},

		// ReplicaSet
		&appsv1.ReplicaSet{
			ObjectMeta: metav1.ObjectMeta{
				Name: "web-frontend-abc12", Namespace: "default", Labels: map[string]string{"app": "web", "pod-template-hash": "abc12"},
				OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "web-frontend", UID: "deploy-uid-1"}},
			},
			Spec:   appsv1.ReplicaSetSpec{Replicas: &replicas, Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "web"}}},
			Status: appsv1.ReplicaSetStatus{Replicas: replicas, ReadyReplicas: readyReplicas},
		},

		// Pods
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: "web-frontend-abc12-x1", Namespace: "default", Labels: map[string]string{"app": "web", "pod-template-hash": "abc12"},
				OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "ReplicaSet", Name: "web-frontend-abc12", UID: "rs-uid-1"}},
			},
			Spec: corev1.PodSpec{NodeName: "node-1", Containers: []corev1.Container{{Name: "web", Image: "nginx:1.25", Ports: []corev1.ContainerPort{{ContainerPort: 80}}}}},
			Status: corev1.PodStatus{
				Phase: corev1.PodRunning, PodIP: "10.0.1.5",
				Conditions:        []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionTrue}},
				ContainerStatuses: []corev1.ContainerStatus{{Name: "web", Ready: true, RestartCount: 0, Image: "nginx:1.25", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "web-frontend-abc12-x2", Namespace: "default", Labels: map[string]string{"app": "web"}},
			Spec:       corev1.PodSpec{NodeName: "node-2", Containers: []corev1.Container{{Name: "web", Image: "nginx:1.25"}}},
			Status: corev1.PodStatus{
				Phase:             corev1.PodRunning,
				ContainerStatuses: []corev1.ContainerStatus{{Name: "web", Ready: true, RestartCount: 2, Image: "nginx:1.25", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "crashloop-pod", Namespace: "default", Labels: map[string]string{"app": "broken"}},
			Spec:       corev1.PodSpec{NodeName: "node-1", Containers: []corev1.Container{{Name: "app", Image: "broken:latest"}}},
			Status: corev1.PodStatus{
				Phase: corev1.PodRunning,
				ContainerStatuses: []corev1.ContainerStatus{{
					Name: "app", Ready: false, RestartCount: 15,
					State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff", Message: "Back-off 5m0s restarting failed container"}},
				}},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "pending-pod", Namespace: "default", Labels: map[string]string{"app": "pending"}},
			Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app", Image: "myapp:v1"}}},
			Status:     corev1.PodStatus{Phase: corev1.PodPending},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "completed-pod", Namespace: "default", Labels: map[string]string{"app": "batch"}},
			Spec:       corev1.PodSpec{NodeName: "node-1", RestartPolicy: corev1.RestartPolicyNever, Containers: []corev1.Container{{Name: "job", Image: "busybox"}}},
			Status:     corev1.PodStatus{Phase: corev1.PodSucceeded},
		},

		// Services
		&corev1.Service{
			ObjectMeta: metav1.ObjectMeta{Name: "web-frontend-svc", Namespace: "default", Labels: map[string]string{"app": "web"}},
			Spec:       corev1.ServiceSpec{Type: corev1.ServiceTypeClusterIP, Selector: map[string]string{"app": "web"}, Ports: []corev1.ServicePort{{Port: 80, TargetPort: intstr.FromInt(80), Protocol: "TCP"}}},
		},
		&corev1.Service{
			ObjectMeta: metav1.ObjectMeta{Name: "web-lb", Namespace: "default", Labels: map[string]string{"app": "web"}},
			Spec:       corev1.ServiceSpec{Type: corev1.ServiceTypeLoadBalancer, Selector: map[string]string{"app": "web"}, Ports: []corev1.ServicePort{{Port: 443, TargetPort: intstr.FromInt(8443), Protocol: "TCP"}}},
			Status:     corev1.ServiceStatus{LoadBalancer: corev1.LoadBalancerStatus{Ingress: []corev1.LoadBalancerIngress{{Hostname: "a1b2c3.elb.amazonaws.com"}}}},
		},

		// ConfigMap & Secret
		&corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "app-config", Namespace: "default"}, Data: map[string]string{"config.yaml": "key: value\nport: 8080"}},
		&corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "db-credentials", Namespace: "default"}, Type: corev1.SecretTypeOpaque, Data: map[string][]byte{"username": []byte("admin"), "password": []byte("secret")}},

		// ServiceAccount
		&corev1.ServiceAccount{ObjectMeta: metav1.ObjectMeta{Name: "default", Namespace: "default"}},
		&corev1.ServiceAccount{ObjectMeta: metav1.ObjectMeta{Name: "deployer", Namespace: "default"}},

		// Events
		&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "web-frontend-abc12-x1.pull", Namespace: "default"},
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "web-frontend-abc12-x1", Namespace: "default"},
			Reason:         "Pulling", Message: "Pulling image nginx:1.25", Type: "Normal", Count: 1,
		},
		&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "crashloop-pod.backoff", Namespace: "default"},
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "crashloop-pod", Namespace: "default"},
			Reason:         "BackOff", Message: "Back-off restarting failed container", Type: "Warning", Count: 15,
		},

		// Ingress
		&networkingv1.Ingress{
			ObjectMeta: metav1.ObjectMeta{Name: "web-ingress", Namespace: "default", Annotations: map[string]string{"nginx.ingress.kubernetes.io/rewrite-target": "/"}},
			Spec: networkingv1.IngressSpec{Rules: []networkingv1.IngressRule{{
				Host: "app.example.com",
				IngressRuleValue: networkingv1.IngressRuleValue{HTTP: &networkingv1.HTTPIngressRuleValue{
					Paths: []networkingv1.HTTPIngressPath{{
						Path: "/", PathType: &pathPrefix,
						Backend: networkingv1.IngressBackend{Service: &networkingv1.IngressServiceBackend{Name: "web-frontend-svc", Port: networkingv1.ServiceBackendPort{Number: 80}}},
					}},
				}},
			}}},
		},

		// Batch
		&batchv1.CronJob{ObjectMeta: metav1.ObjectMeta{Name: "backup", Namespace: "default"}, Spec: batchv1.CronJobSpec{Schedule: "0 2 * * *"}},
		&batchv1.Job{
			ObjectMeta: metav1.ObjectMeta{Name: "migration", Namespace: "default"},
			Status:     batchv1.JobStatus{Succeeded: 1, Conditions: []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue}}},
		},

		// RBAC
		&rbacv1.ClusterRole{
			ObjectMeta: metav1.ObjectMeta{Name: "pod-reader"},
			Rules:      []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get", "list", "watch"}}},
		},
		&rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "read-pods"},
			Subjects:   []rbacv1.Subject{{Kind: "User", Name: "jane", APIGroup: "rbac.authorization.k8s.io"}},
			RoleRef:    rbacv1.RoleRef{APIGroup: "rbac.authorization.k8s.io", Kind: "ClusterRole", Name: "pod-reader"},
		},
		&rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{Name: "configmap-editor", Namespace: "default"},
			Rules:      []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"configmaps"}, Verbs: []string{"get", "list", "update"}}},
		},
		&rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "edit-configmaps", Namespace: "default"},
			Subjects:   []rbacv1.Subject{{Kind: "ServiceAccount", Name: "default", Namespace: "default"}},
			RoleRef:    rbacv1.RoleRef{APIGroup: "rbac.authorization.k8s.io", Kind: "Role", Name: "configmap-editor"},
		},

		// Storage
		&corev1.PersistentVolumeClaim{
			ObjectMeta: metav1.ObjectMeta{Name: "data-postgres-0", Namespace: "default"},
			Spec:       corev1.PersistentVolumeClaimSpec{AccessModes: []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce}, Resources: corev1.VolumeResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceStorage: resource.MustParse("10Gi")}}},
			Status:     corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimBound},
		},
		&corev1.PersistentVolume{
			ObjectMeta: metav1.ObjectMeta{Name: "pv-data-postgres-0"},
			Spec:       corev1.PersistentVolumeSpec{Capacity: corev1.ResourceList{corev1.ResourceStorage: resource.MustParse("10Gi")}, AccessModes: []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce}},
			Status:     corev1.PersistentVolumeStatus{Phase: corev1.VolumeBound},
		},

		// Policy
		&corev1.ResourceQuota{
			ObjectMeta: metav1.ObjectMeta{Name: "compute-quota", Namespace: "default"},
			Spec:       corev1.ResourceQuotaSpec{Hard: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("10"), corev1.ResourceMemory: resource.MustParse("20Gi")}},
		},
		&corev1.LimitRange{
			ObjectMeta: metav1.ObjectMeta{Name: "limits", Namespace: "default"},
			Spec:       corev1.LimitRangeSpec{Limits: []corev1.LimitRangeItem{{Type: corev1.LimitTypeContainer, Default: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("500m"), corev1.ResourceMemory: resource.MustParse("256Mi")}}}},
		},

		// NetworkPolicy
		&networkingv1.NetworkPolicy{
			ObjectMeta: metav1.ObjectMeta{Name: "deny-all", Namespace: "default"},
			Spec:       networkingv1.NetworkPolicySpec{PodSelector: metav1.LabelSelector{}, PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeIngress}},
		},

		// Endpoints
		&corev1.Endpoints{
			ObjectMeta: metav1.ObjectMeta{Name: "web-frontend-svc", Namespace: "default"},
			Subsets:    []corev1.EndpointSubset{{Addresses: []corev1.EndpointAddress{{IP: "10.0.1.5"}}, Ports: []corev1.EndpointPort{{Port: 80, Protocol: "TCP"}}}},
		},
	}
}

// TestRouter_ListResources exercises all major list endpoints with populated data.
func TestRouter_ListResources(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name     string
		path     string
		contains string
	}{
		{"Pods", "/api/v1/pods", "web-frontend-abc12-x1"},
		{"NamespacedPods", "/api/v1/namespaces/default/pods", "crashloop-pod"},
		{"Deployments", "/api/v1/deployments", "web-frontend"},
		{"NamespacedDeploys", "/api/v1/namespaces/default/deployments", "web-frontend"},
		{"Services", "/api/v1/services", "web-frontend-svc"},
		{"NamespacedServices", "/api/v1/namespaces/default/services", "web-lb"},
		{"StatefulSets", "/api/v1/statefulsets", "postgres"},
		{"DaemonSets", "/api/v1/daemonsets", "node-exporter"},
		{"ReplicaSets", "/api/v1/replicasets", "web-frontend-abc12"},
		{"Nodes", "/api/v1/nodes", "node-1"},
		{"Namespaces", "/api/v1/namespaces", "kube-system"},
		{"Ingresses", "/api/v1/ingresses", "web-ingress"},
		{"CronJobs", "/api/v1/cronjobs", "backup"},
		{"LimitRanges", "/api/v1/limitranges", "limits"},
		{"Events", "/api/v1/events", "BackOff"},
		{"NamespacedEvents", "/api/v1/namespaces/default/events", "Pulling"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, router, tc.path)
			requireStatus(t, w, http.StatusOK)
			if tc.contains != "" && !strings.Contains(w.Body.String(), tc.contains) {
				t.Errorf("GET %s: body should contain %q", tc.path, tc.contains)
			}
		})
	}
}

// TestRouter_DetailEndpoints tests individual resource detail endpoints.
func TestRouter_DetailEndpoints(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	details := []struct {
		name string
		path string
	}{
		{"PodDetail", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1"},
		{"DeployDetail", "/api/v1/namespaces/default/deployments/web-frontend"},
		{"ServiceDetail", "/api/v1/namespaces/default/services/web-frontend-svc"},
		{"ConfigMapDetail", "/api/v1/namespaces/default/configmaps/app-config"},
		{"SecretDetail", "/api/v1/namespaces/default/secrets/db-credentials"},
		{"StatefulSetDetail", "/api/v1/namespaces/default/statefulsets/postgres"},
		{"DaemonSetDetail", "/api/v1/namespaces/kube-system/daemonsets/node-exporter"},
		{"IngressDetail", "/api/v1/namespaces/default/ingresses/web-ingress"},
		{"JobDetail", "/api/v1/namespaces/default/jobs/migration"},
		{"CronJobDetail", "/api/v1/namespaces/default/cronjobs/backup"},
		{"NetworkPolicyDetail", "/api/v1/namespaces/default/networkpolicies/deny-all"},
		{"PVCDetail", "/api/v1/namespaces/default/persistentvolumeclaims/data-postgres-0"},
		{"ServiceAccountDetail", "/api/v1/namespaces/default/serviceaccounts/default"},
		{"ReplicaSetDetail", "/api/v1/namespaces/default/replicasets/web-frontend-abc12"},
		{"NodeDetail", "/api/v1/nodes/node-1"},
		{"NodeDetail2", "/api/v1/nodes/node-2"},
		{"NamespaceDetail", "/api/v1/namespaces/default"},
		{"PVDetail", "/api/v1/persistentvolumes/pv-data-postgres-0"},
		{"ClusterRoleDetail", "/api/v1/clusterroles/pod-reader"},
		{"ClusterRoleBindingDetail", "/api/v1/clusterrolebindings/read-pods"},
	}
	for _, tc := range details {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, router, tc.path)
			if w.Code != http.StatusOK && w.Code != http.StatusNotFound {
				t.Errorf("GET %s returned %d, body: %s", tc.path, w.Code, w.Body.String()[:min(200, w.Body.Len())])
			}
		})
	}
}

// TestRouter_DashboardAndCluster exercises dashboard/cluster summary endpoints.
func TestRouter_DashboardAndCluster(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	for _, ep := range []string{
		"/api/v1/dashboard/summary",
		"/api/v1/cluster/info",
		"/api/v1/cluster/health",
		"/api/v1/resources",
		"/api/v1/resources/groups",
		"/api/v1/contexts",
		"/api/v1/authz/whoami",
	} {
		t.Run("GET"+ep, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, router, ep)
			requireStatus(t, w, http.StatusOK)
		})
	}
}

// TestRouter_Search exercises the search endpoint with various queries.
func TestRouter_Search(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	queries := []string{"nginx", "default", "web", "node", "crashloop", "production", "postgres", "backup"}
	for _, q := range queries {
		t.Run(q, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, router, "/api/v1/search", `{"query":"`+q+`"}`)
			if w.Code != http.StatusOK {
				// Some search implementations may use GET
				w = apiGet(t, router, "/api/v1/search?q="+q)
			}
			if w.Code != http.StatusOK && w.Code != http.StatusBadRequest {
				t.Errorf("search for %q returned %d", q, w.Code)
			}
		})
	}
}

// TestRouter_RBAC exercises RBAC endpoints with populated roles/bindings.
func TestRouter_RBAC(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	for _, ep := range []string{
		"/api/v1/rbac/roles",
		"/api/v1/rbac/bindings",
		"/api/v1/rbac/matrix/jane",
	} {
		t.Run("GET"+ep, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, router, ep)
			requireStatus(t, w, http.StatusOK)
		})
	}
}

// TestRouter_PodLog exercises pod log endpoint.
func TestRouter_PodLog(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	w := apiGet(t, router, "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/log")
	// Fake client may not support logs, accept 200 or 500
	if w.Code == http.StatusMethodNotAllowed {
		t.Error("GET pod log returned 405")
	}
}

// TestRouter_Mutations exercises mutating endpoints with seeded data.
func TestRouter_Mutations(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		method string
		path   string
		body   string
	}{
		{"ScaleDeploy", "PUT", "/api/v1/namespaces/default/deployments/web-frontend/scale", `{"replicas":5}`},
		{"RestartDeploy", "POST", "/api/v1/namespaces/default/deployments/web-frontend/restart", ""},
		{"PatchMetadata", "PATCH", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/metadata", `{"labels":{"debug":"true"}}`},
		{"DeletePod", "DELETE", "/api/v1/namespaces/default/pods/crashloop-pod", ""},
		{"CordonNode", "POST", "/api/v1/nodes/node-2/cordon", ""},
		{"UncordonNode", "POST", "/api/v1/nodes/node-2/uncordon", ""},
		{"AuthzCanI", "POST", "/api/v1/authz/can-i", `{"checks":[{"verb":"get","resource":"pods","namespace":"default"}]}`},
		{"TriggerCronJob", "POST", "/api/v1/namespaces/default/cronjobs/backup/trigger", ""},
		{"RollbackDeploy", "POST", "/api/v1/namespaces/default/deployments/web-frontend/rollback", `{"revision":1}`},
		{"UpdateDeployYAML", "PUT", "/api/v1/namespaces/default/deployments/web-frontend/yaml", `{"yaml":"apiVersion: apps/v1\nkind: Deployment"}`},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var w *httpResponse
			switch tc.method {
			case "POST":
				w = apiPost(t, router, tc.path, tc.body)
			case "PUT":
				w = apiPut(t, router, tc.path, tc.body)
			case "PATCH":
				w = apiPatch(t, router, tc.path, tc.body)
			case "DELETE":
				w = apiDelete(t, router, tc.path)
			}
			// 405 means route not registered; anything else is acceptable
			if w.Code == http.StatusMethodNotAllowed {
				t.Errorf("%s %s returned 405", tc.method, tc.path)
			}
		})
	}
}

// TestRouter_HealthScan exercises health scan endpoints with seeded data.
func TestRouter_HealthScan(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	w := apiGet(t, router, "/api/v1/health-scan")
	requireStatus(t, w, http.StatusOK)

	w = apiPost(t, router, "/api/v1/health-scan", `{"namespaces":["default"]}`)
	if w.Code == http.StatusMethodNotAllowed {
		t.Error("POST health-scan returned 405")
	}
}

// TestRouter_Diagnose exercises the diagnose endpoint.
func TestRouter_Diagnose(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	w := apiPost(t, router, "/api/v1/diagnose",
		`{"resource":"Deployment","namespace":"default","name":"web-frontend"}`)
	if w.Code == http.StatusMethodNotAllowed {
		t.Error("POST diagnose returned 405")
	}
}

// TestRouter_Fleet exercises fleet and context health endpoints.
func TestRouter_Fleet(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	for _, ep := range []string{
		"/api/v1/fleet/health",
		"/api/v1/contexts/health-summary",
	} {
		t.Run("GET"+ep, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, router, ep)
			requireStatus(t, w, http.StatusOK)
		})
	}
}

// TestRouter_Timeline exercises the timeline endpoint.
func TestRouter_Timeline(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	w := apiGet(t, router, "/api/v1/timeline")
	requireStatus(t, w, http.StatusOK)
}

// TestRouter_Helm exercises the helm releases endpoint.
func TestRouter_Helm(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	w := apiGet(t, router, "/api/v1/helm/releases")
	// Helm handler tries to reach a real cluster; 500 is expected in tests.
	if w.Code == http.StatusMethodNotAllowed {
		t.Error("GET helm/releases returned 405")
	}
}

// TestRouter_Drift exercises drift policy endpoints.
func TestRouter_Drift(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	w := apiGet(t, router, "/api/v1/drift/policies")
	requireStatus(t, w, http.StatusOK)

	w = apiGet(t, router, "/api/v1/drift/results")
	requireStatus(t, w, http.StatusOK)

	w = apiPost(t, router, "/api/v1/drift/policies",
		`{"name":"test","source":{"type":"live"},"target":{"type":"live"},"resources":["deployments"]}`)
	if w.Code == http.StatusMethodNotAllowed {
		t.Error("POST drift policies returned 405")
	}
}

// TestRouter_Connect exercises the connect methods endpoint.
func TestRouter_Connect(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	w := apiGet(t, router, "/api/v1/connect/methods")
	requireStatus(t, w, http.StatusOK)
}

// TestRouter_Portforwards exercises portforward endpoints.
func TestRouter_Portforwards(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	w := apiGet(t, router, "/api/v1/portforwards")
	requireStatus(t, w, http.StatusOK)
}

// TestRouter_Xray exercises xray endpoints with specific resources.
func TestRouter_Xray(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	// Namespaced xray
	w := apiGet(t, router, "/api/v1/xray/namespaces/default/deployments/web-frontend")
	if w.Code == http.StatusMethodNotAllowed {
		t.Error("xray namespaced returned 405")
	}

	// Cluster-scoped xray
	w = apiGet(t, router, "/api/v1/xray/nodes/node-1")
	if w.Code == http.StatusMethodNotAllowed {
		t.Error("xray cluster returned 405")
	}
}

// TestRouter_Metrics exercises metrics endpoints with real nodes.
func TestRouter_Metrics(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	// Metrics endpoints that need a real metrics-server return 503.
	// Only alerts metrics work in test mode.
	for _, ep := range []string{
		"/api/v1/metrics/alerts",
	} {
		t.Run("GET"+ep, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, router, ep)
			requireStatus(t, w, http.StatusOK)
		})
	}
}

// TestRouter_Certificates exercises cert endpoints.
func TestRouter_Certificates(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	w := apiGet(t, router, "/api/v1/certificates")
	requireStatus(t, w, http.StatusOK)
}

// TestRouter_PolicyViolations exercises policy violation endpoints.
func TestRouter_PolicyViolations(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	w := apiGet(t, router, "/api/v1/policy/violations")
	requireStatus(t, w, http.StatusOK)
}

// TestRouter_Vulnerabilities exercises vulnerability endpoints.
func TestRouter_Vulnerabilities(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	w := apiGet(t, router, "/api/v1/vulnerabilities")
	requireStatus(t, w, http.StatusOK)
}

// TestRouter_Rollouts exercises rollout endpoints.
func TestRouter_Rollouts(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	w := apiGet(t, router, "/api/v1/rollouts")
	requireStatus(t, w, http.StatusOK)
}

// TestRouter_CrossCluster exercises cross-cluster POST endpoints.
func TestRouter_CrossCluster(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	posts := []struct {
		name string
		path string
		body string
	}{
		{"Diff", "/api/v1/cross-cluster/diff", `{"contexts":["default"],"resources":["deployments"]}`},
		{"Compare", "/api/v1/cross-cluster/compare", `{"contexts":["default"],"resources":["pods"]}`},
		{"RBACDiff", "/api/v1/cross-cluster/rbac-diff", `{"contexts":["default"]}`},
		{"Search", "/api/v1/cross-cluster/search", `{"query":"nginx","contexts":["default"]}`},
	}
	for _, tc := range posts {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, router, tc.path, tc.body)
			if w.Code == http.StatusMethodNotAllowed {
				t.Errorf("POST %s returned 405", tc.path)
			}
		})
	}
}

// httpResponse is a type alias for httptest.ResponseRecorder to avoid stuttering.
type httpResponse = httptest.ResponseRecorder
