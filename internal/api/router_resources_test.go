// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	storagev1 "k8s.io/api/storage/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// resources_list.go - handleGetResource switch cases

// richTestObjects returns one or more objects of each resource type, for the
// tests of every type's list and get.
func richTestObjects() []runtime.Object {
	replicas := int32(2)
	return []runtime.Object{
		// Pods
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "web-pod", Namespace: "default", Labels: map[string]string{"app": "web"}},
			Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "nginx", Image: "nginx:1.25"}}},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		},
		// Deployments
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "web-deploy", Namespace: "default", Labels: map[string]string{"app": "web"}},
			Spec: appsv1.DeploymentSpec{
				Replicas: &replicas,
				Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "web"}},
				Template: corev1.PodTemplateSpec{
					ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "web"}},
					Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "nginx", Image: "nginx:1.25"}}},
				},
			},
		},
		// StatefulSets
		&appsv1.StatefulSet{
			ObjectMeta: metav1.ObjectMeta{Name: "db-sts", Namespace: "default"},
			Spec: appsv1.StatefulSetSpec{
				Replicas: &replicas,
				Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "db"}},
				Template: corev1.PodTemplateSpec{
					ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "db"}},
					Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "postgres", Image: "postgres:16"}}},
				},
			},
		},
		// DaemonSets
		&appsv1.DaemonSet{
			ObjectMeta: metav1.ObjectMeta{Name: "log-ds", Namespace: "default"},
			Spec: appsv1.DaemonSetSpec{
				Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "logs"}},
				Template: corev1.PodTemplateSpec{
					ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "logs"}},
					Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "fluentd", Image: "fluentd:latest"}}},
				},
			},
		},
		// ReplicaSets
		&appsv1.ReplicaSet{
			ObjectMeta: metav1.ObjectMeta{
				Name: "web-rs", Namespace: "default", Labels: map[string]string{"app": "web"},
				Annotations: map[string]string{"deployment.kubernetes.io/revision": "1"},
				OwnerReferences: []metav1.OwnerReference{{
					APIVersion: "apps/v1", Kind: "Deployment", Name: "web-deploy", UID: "deploy-uid",
				}},
			},
			Spec: appsv1.ReplicaSetSpec{
				Replicas: &replicas,
				Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "web"}},
				Template: corev1.PodTemplateSpec{
					ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "web"}},
					Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "nginx", Image: "nginx:1.25"}}},
				},
			},
		},
		// Services
		&corev1.Service{
			ObjectMeta: metav1.ObjectMeta{Name: "web-svc", Namespace: "default"},
			Spec:       corev1.ServiceSpec{Ports: []corev1.ServicePort{{Port: 80}}, Selector: map[string]string{"app": "web"}},
		},
		// ConfigMaps
		&corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{Name: "app-config", Namespace: "default"},
			Data:       map[string]string{"key": "value"},
		},
		// Secrets
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "app-secret", Namespace: "default"},
			Data:       map[string][]byte{"password": []byte("s3cret")},
			Type:       corev1.SecretTypeOpaque,
		},
		// PVCs
		&corev1.PersistentVolumeClaim{
			ObjectMeta: metav1.ObjectMeta{Name: "data-pvc", Namespace: "default"},
			Spec: corev1.PersistentVolumeClaimSpec{
				AccessModes: []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce},
				Resources:   corev1.VolumeResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceStorage: resource.MustParse("10Gi")}},
			},
		},
		// Ingresses
		&networkingv1.Ingress{
			ObjectMeta: metav1.ObjectMeta{Name: "web-ingress", Namespace: "default"},
			Spec: networkingv1.IngressSpec{
				Rules: []networkingv1.IngressRule{{Host: "example.com"}},
			},
		},
		// Endpoints
		&corev1.Endpoints{
			ObjectMeta: metav1.ObjectMeta{Name: "web-ep", Namespace: "default"},
		},
		// NetworkPolicies
		&networkingv1.NetworkPolicy{
			ObjectMeta: metav1.ObjectMeta{Name: "np-deny", Namespace: "default"},
		},
		// ServiceAccounts
		&corev1.ServiceAccount{
			ObjectMeta: metav1.ObjectMeta{Name: "deploy-sa", Namespace: "default"},
		},
		// Jobs
		&batchv1.Job{
			ObjectMeta: metav1.ObjectMeta{Name: "migrate-job", Namespace: "default"},
			Spec: batchv1.JobSpec{
				Template: corev1.PodTemplateSpec{
					Spec: corev1.PodSpec{
						Containers:    []corev1.Container{{Name: "worker", Image: "busybox"}},
						RestartPolicy: corev1.RestartPolicyNever,
					},
				},
			},
		},
		// CronJobs
		&batchv1.CronJob{
			ObjectMeta: metav1.ObjectMeta{Name: "backup-cj", Namespace: "default"},
			Spec: batchv1.CronJobSpec{
				Schedule: "0 2 * * *",
				JobTemplate: batchv1.JobTemplateSpec{
					Spec: batchv1.JobSpec{
						Template: corev1.PodTemplateSpec{
							Spec: corev1.PodSpec{
								Containers:    []corev1.Container{{Name: "backup", Image: "busybox"}},
								RestartPolicy: corev1.RestartPolicyNever,
							},
						},
					},
				},
			},
		},
		// Nodes
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{Name: "node-1", Labels: map[string]string{"node-role.kubernetes.io/control-plane": ""}},
			Status: corev1.NodeStatus{
				Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionTrue}},
				Capacity:   corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("4"), corev1.ResourceMemory: resource.MustParse("16Gi")},
			},
		},
		// PersistentVolumes
		&corev1.PersistentVolume{
			ObjectMeta: metav1.ObjectMeta{Name: "pv-001"},
			Spec: corev1.PersistentVolumeSpec{
				Capacity: corev1.ResourceList{corev1.ResourceStorage: resource.MustParse("100Gi")},
				PersistentVolumeSource: corev1.PersistentVolumeSource{
					HostPath: &corev1.HostPathVolumeSource{Path: "/data"},
				},
				AccessModes: []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce},
			},
		},
		// StorageClasses
		&storagev1.StorageClass{
			ObjectMeta:  metav1.ObjectMeta{Name: "fast-ssd"},
			Provisioner: "ebs.csi.aws.com",
		},
		// Namespaces
		&corev1.Namespace{
			ObjectMeta: metav1.ObjectMeta{Name: "production"},
		},
		// RBAC
		&rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{Name: "pod-reader", Namespace: "default"},
			Rules:      []rbacv1.PolicyRule{{Verbs: []string{"get", "list"}, APIGroups: []string{""}, Resources: []string{"pods"}}},
		},
		&rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "read-pods", Namespace: "default"},
			Subjects:   []rbacv1.Subject{{Kind: "User", Name: "alice"}},
			RoleRef:    rbacv1.RoleRef{APIGroup: "rbac.authorization.k8s.io", Kind: "Role", Name: "pod-reader"},
		},
		&rbacv1.ClusterRole{
			ObjectMeta: metav1.ObjectMeta{Name: "cluster-reader"},
			Rules:      []rbacv1.PolicyRule{{Verbs: []string{"get", "list"}, APIGroups: []string{""}, Resources: []string{"*"}}},
		},
		&rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "cluster-read-all"},
			Subjects:   []rbacv1.Subject{{Kind: "Group", Name: "devops"}},
			RoleRef:    rbacv1.RoleRef{APIGroup: "rbac.authorization.k8s.io", Kind: "ClusterRole", Name: "cluster-reader"},
		},
		// Events
		&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "web-pod.abc123", Namespace: "default"},
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Namespace: "default", Name: "web-pod"},
			Reason:         "Pulled",
			Message:        "Pulled image nginx:1.25",
			Type:           "Normal",
		},
		// ResourceQuota
		&corev1.ResourceQuota{
			ObjectMeta: metav1.ObjectMeta{Name: "compute-quota", Namespace: "default"},
			Spec: corev1.ResourceQuotaSpec{
				Hard: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("10")},
			},
		},
		// LimitRange
		&corev1.LimitRange{
			ObjectMeta: metav1.ObjectMeta{Name: "default-limits", Namespace: "default"},
		},
	}
}

func TestGetResource_AllTypes(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	cases := []struct {
		resource string
		name     string
	}{
		{"pods", "web-pod"},
		{"deployments", "web-deploy"},
		{"statefulsets", "db-sts"},
		{"daemonsets", "log-ds"},
		{"replicasets", "web-rs"},
		{"services", "web-svc"},
		{"configmaps", "app-config"},
		{"secrets", "app-secret"},
		{"persistentvolumeclaims", "data-pvc"},
		{"ingresses", "web-ingress"},
		{"endpoints", "web-ep"},
		{"networkpolicies", "np-deny"},
		{"serviceaccounts", "deploy-sa"},
		{"jobs", "migrate-job"},
		{"cronjobs", "backup-cj"},
		{"roles", "pod-reader"},
		{"rolebindings", "read-pods"},
	}
	for _, tc := range cases {
		t.Run(tc.resource+"/"+tc.name, func(t *testing.T) {
			rec := apiGet(t, r, "/api/v1/namespaces/default/"+tc.resource+"/"+tc.name)
			if rec.Code == http.StatusNotFound || rec.Code == http.StatusMethodNotAllowed {
				t.Errorf("GET %s/%s: status=%d body=%s", tc.resource, tc.name, rec.Code, rec.Body.String())
			}
		})
	}
}

func TestGetResource_Secrets_ShowValues(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiGet(t, r, "/api/v1/namespaces/default/secrets/app-secret?showValues=true")
	if rec.Code >= 500 {
		t.Errorf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestGetResource_UnknownType(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiGet(t, r, "/api/v1/namespaces/default/unknownresource/foo")
	if rec.Code == http.StatusOK {
		t.Error("expected non-200 for unknown resource type")
	}
}

func TestList_AllNamespacedResources(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	endpoints := []string{
		"/api/v1/namespaces/default/pods",
		"/api/v1/namespaces/default/deployments",
		"/api/v1/namespaces/default/statefulsets",
		"/api/v1/namespaces/default/daemonsets",
		"/api/v1/namespaces/default/services",
		"/api/v1/namespaces/default/cronjobs",
		"/api/v1/namespaces/default/ingresses",
		"/api/v1/namespaces/default/replicasets",
		"/api/v1/namespaces/default/events",
		"/api/v1/namespaces/default/limitranges",
	}
	for _, ep := range endpoints {
		t.Run(ep, func(t *testing.T) {
			rec := apiGet(t, r, ep)
			if rec.Code >= 500 {
				t.Errorf("GET %s: status=%d body=%s", ep, rec.Code, rec.Body.String())
			}
		})
	}
}

func TestList_AllClusterResources(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	endpoints := []string{
		"/api/v1/pods",
		"/api/v1/deployments",
		"/api/v1/services",
		"/api/v1/statefulsets",
		"/api/v1/daemonsets",
		"/api/v1/cronjobs",
		"/api/v1/ingresses",
		"/api/v1/replicasets",
		"/api/v1/horizontalpodautoscalers",
		"/api/v1/poddisruptionbudgets",
		"/api/v1/limitranges",
		"/api/v1/nodes",
		"/api/v1/namespaces",
	}
	for _, ep := range endpoints {
		t.Run(ep, func(t *testing.T) {
			rec := apiGet(t, r, ep)
			if rec.Code >= 500 {
				t.Errorf("GET %s: status=%d body=%s", ep, rec.Code, rec.Body.String())
			}
		})
	}
}

func TestList_WithPagination(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	rec := apiGet(t, r, "/api/v1/pods?limit=1")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}
	rec = apiGet(t, r, "/api/v1/pods?limit=1000000")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}
	rec = apiGet(t, r, "/api/v1/pods?limit=invalid")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}
}

func TestList_WithLabelSelector(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	rec := apiGet(t, r, "/api/v1/namespaces/default/pods?labelSelector=app%3Dweb")
	if rec.Code >= 500 {
		t.Errorf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestGetClusterResources(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	cases := []struct {
		path string
	}{
		{"/api/v1/nodes/node-1"},
		{"/api/v1/persistentvolumes/pv-001"},
		{"/api/v1/storageclasses/fast-ssd"},
		{"/api/v1/clusterroles/cluster-reader"},
		{"/api/v1/clusterrolebindings/cluster-read-all"},
		{"/api/v1/namespaces/production"},
	}
	for _, tc := range cases {
		t.Run(tc.path, func(t *testing.T) {
			rec := apiGet(t, r, tc.path)
			if rec.Code >= 500 {
				t.Errorf("GET %s: status=%d body=%s", tc.path, rec.Code, rec.Body.String())
			}
		})
	}
}

// resources_mutate.go

func TestRestartResource(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	resources := []struct {
		resource string
		name     string
	}{
		{"deployments", "web-deploy"},
		{"statefulsets", "db-sts"},
		{"daemonsets", "log-ds"},
	}
	for _, tc := range resources {
		t.Run(tc.resource, func(t *testing.T) {
			rec := apiPost(t, r, "/api/v1/namespaces/default/"+tc.resource+"/"+tc.name+"/restart", "")
			// May succeed or may fail due to impersonation, but should not 405
			if rec.Code == http.StatusMethodNotAllowed {
				t.Errorf("restart %s: 405", tc.resource)
			}
		})
	}
}

func TestRestartResource_Unsupported(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPost(t, r, "/api/v1/namespaces/default/services/web-svc/restart", "")
	if rec.Code == http.StatusOK {
		t.Error("expected non-200 for unsupported restart resource")
	}
}

func TestScaleResource(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	resources := []struct {
		resource string
		name     string
	}{
		{"deployments", "web-deploy"},
		{"statefulsets", "db-sts"},
		{"replicasets", "web-rs"},
	}
	for _, tc := range resources {
		t.Run(tc.resource, func(t *testing.T) {
			rec := apiPut(t, r, "/api/v1/namespaces/default/"+tc.resource+"/"+tc.name+"/scale", `{"replicas":3}`)
			if rec.Code == http.StatusMethodNotAllowed {
				t.Errorf("scale %s: 405", tc.resource)
			}
		})
	}
}

func TestScaleResource_InvalidBody(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPut(t, r, "/api/v1/namespaces/default/deployments/web-deploy/scale", `not-json`)
	if rec.Code == http.StatusOK {
		t.Error("expected error for invalid JSON")
	}
}

func TestScaleResource_NegativeReplicas(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPut(t, r, "/api/v1/namespaces/default/deployments/web-deploy/scale", `{"replicas":-1}`)
	if rec.Code == http.StatusOK {
		t.Error("expected error for negative replicas")
	}
}

func TestDeleteResource_AllTypes(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	cases := []struct {
		path string
	}{
		{"/api/v1/namespaces/default/pods/web-pod"},
		{"/api/v1/namespaces/default/deployments/web-deploy"},
		{"/api/v1/namespaces/default/statefulsets/db-sts"},
		{"/api/v1/namespaces/default/daemonsets/log-ds"},
		{"/api/v1/namespaces/default/replicasets/web-rs"},
		{"/api/v1/namespaces/default/services/web-svc"},
		{"/api/v1/namespaces/default/configmaps/app-config"},
		{"/api/v1/namespaces/default/secrets/app-secret"},
		{"/api/v1/namespaces/default/jobs/migrate-job"},
		{"/api/v1/namespaces/default/cronjobs/backup-cj"},
		{"/api/v1/namespaces/default/ingresses/web-ingress"},
		{"/api/v1/namespaces/default/endpoints/web-ep"},
		{"/api/v1/namespaces/default/networkpolicies/np-deny"},
		{"/api/v1/namespaces/default/persistentvolumeclaims/data-pvc"},
		{"/api/v1/namespaces/default/serviceaccounts/deploy-sa"},
		{"/api/v1/namespaces/default/roles/pod-reader"},
		{"/api/v1/namespaces/default/rolebindings/read-pods"},
	}
	for _, tc := range cases {
		t.Run(tc.path, func(t *testing.T) {
			rec := apiDelete(t, r, tc.path)
			// Should not be 405 (route must match).
			if rec.Code == http.StatusMethodNotAllowed {
				t.Errorf("DELETE %s: 405", tc.path)
			}
		})
	}
}

func TestDeleteResource_WithGracePeriod(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodDelete, "/api/v1/namespaces/default/pods/web-pod?gracePeriod=30&propagation=Foreground", nil)
	r.ServeHTTP(rec, req)
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestDeleteClusterResource(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	cases := []string{
		"/api/v1/cluster/nodes/node-1",
		"/api/v1/cluster/namespaces/production",
		"/api/v1/cluster/persistentvolumes/pv-001",
		"/api/v1/cluster/storageclasses/fast-ssd",
		"/api/v1/cluster/clusterroles/cluster-reader",
		"/api/v1/cluster/clusterrolebindings/cluster-read-all",
	}
	for _, path := range cases {
		t.Run(path, func(t *testing.T) {
			rec := apiDelete(t, r, path)
			if rec.Code == http.StatusMethodNotAllowed {
				t.Errorf("DELETE %s: 405", path)
			}
		})
	}
}

func TestTriggerCronJob(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPost(t, r, "/api/v1/namespaces/default/cronjobs/backup-cj/trigger", "")
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405 for trigger")
	}
}

func TestTriggerCronJob_NotFound(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t)
	rec := apiPost(t, r, "/api/v1/namespaces/default/cronjobs/nonexistent/trigger", "")
	if rec.Code == http.StatusOK {
		t.Error("expected error for nonexistent cronjob")
	}
}

func TestApplyYAML_Deployment(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	yaml := `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-deploy
  namespace: default
spec:
  replicas: 3
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
      - name: nginx
        image: nginx:1.26`
	body := fmt.Sprintf(`{"yaml": %s}`, jsonStr(yaml))
	rec := apiPut(t, r, "/api/v1/namespaces/default/deployments/web-deploy/yaml", body)
	if rec.Code == http.StatusMethodNotAllowed {
		t.Errorf("405")
	}
}

func TestApplyYAML_Service(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	yaml := `apiVersion: v1
kind: Service
metadata:
  name: web-svc
  namespace: default
spec:
  ports:
  - port: 8080
  selector:
    app: web`
	body := fmt.Sprintf(`{"yaml": %s}`, jsonStr(yaml))
	rec := apiPut(t, r, "/api/v1/namespaces/default/services/web-svc/yaml", body)
	if rec.Code == http.StatusMethodNotAllowed {
		t.Errorf("405")
	}
}

func TestApplyYAML_ConfigMap(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	yaml := `apiVersion: v1
kind: ConfigMap
metadata:
  name: app-config
  namespace: default
data:
  newkey: newvalue`
	body := fmt.Sprintf(`{"yaml": %s}`, jsonStr(yaml))
	rec := apiPut(t, r, "/api/v1/namespaces/default/configmaps/app-config/yaml", body)
	if rec.Code == http.StatusMethodNotAllowed {
		t.Errorf("405")
	}
}

func TestApplyYAML_Secret(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	yaml := `apiVersion: v1
kind: Secret
metadata:
  name: app-secret
  namespace: default
type: Opaque
stringData:
  password: newsecret`
	body := fmt.Sprintf(`{"yaml": %s}`, jsonStr(yaml))
	rec := apiPut(t, r, "/api/v1/namespaces/default/secrets/app-secret/yaml", body)
	if rec.Code == http.StatusMethodNotAllowed {
		t.Errorf("405")
	}
}

func TestApplyYAML_StatefulSet(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	yaml := `apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: db-sts
  namespace: default
spec:
  replicas: 3
  selector:
    matchLabels:
      app: db
  template:
    metadata:
      labels:
        app: db
    spec:
      containers:
      - name: postgres
        image: postgres:17`
	body := fmt.Sprintf(`{"yaml": %s}`, jsonStr(yaml))
	rec := apiPut(t, r, "/api/v1/namespaces/default/statefulsets/db-sts/yaml", body)
	if rec.Code == http.StatusMethodNotAllowed {
		t.Errorf("405")
	}
}

func TestApplyYAML_DaemonSet(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	yaml := `apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: log-ds
  namespace: default
spec:
  selector:
    matchLabels:
      app: logs
  template:
    metadata:
      labels:
        app: logs
    spec:
      containers:
      - name: fluentd
        image: fluentd:v2`
	body := fmt.Sprintf(`{"yaml": %s}`, jsonStr(yaml))
	rec := apiPut(t, r, "/api/v1/namespaces/default/daemonsets/log-ds/yaml", body)
	if rec.Code == http.StatusMethodNotAllowed {
		t.Errorf("405")
	}
}

func TestApplyYAML_InvalidYAML(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPut(t, r, "/api/v1/namespaces/default/deployments/web-deploy/yaml", `{"yaml": "not: valid: yaml: {{{"}`)
	if rec.Code == http.StatusOK {
		t.Error("expected error for invalid YAML")
	}
}

func TestApplyYAML_EmptyBody(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPut(t, r, "/api/v1/namespaces/default/deployments/web-deploy/yaml", "")
	if rec.Code == http.StatusOK {
		t.Error("expected error for empty body")
	}
}

func TestApplyYAML_NameMismatch(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	yaml := `apiVersion: apps/v1
kind: Deployment
metadata:
  name: wrong-name
  namespace: default
spec:
  replicas: 1
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
      - name: nginx
        image: nginx:1.25`
	body := fmt.Sprintf(`{"yaml": %s}`, jsonStr(yaml))
	rec := apiPut(t, r, "/api/v1/namespaces/default/deployments/web-deploy/yaml", body)
	if rec.Code == http.StatusOK {
		t.Error("expected error for name mismatch")
	}
}

func TestRollbackDeployment(t *testing.T) {
	t.Parallel()
	objs := richTestObjects()
	// Add a second ReplicaSet with revision 2
	replicas := int32(2)
	objs = append(objs, &appsv1.ReplicaSet{
		ObjectMeta: metav1.ObjectMeta{
			Name: "web-rs-v2", Namespace: "default",
			Labels:      map[string]string{"app": "web"},
			Annotations: map[string]string{"deployment.kubernetes.io/revision": "2"},
			OwnerReferences: []metav1.OwnerReference{{
				APIVersion: "apps/v1", Kind: "Deployment", Name: "web-deploy", UID: "deploy-uid",
			}},
		},
		Spec: appsv1.ReplicaSetSpec{
			Replicas: &replicas,
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "web"}},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "web"}},
				Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "nginx", Image: "nginx:1.24"}}},
			},
		},
	})
	_, r := testFullAPIRouter(t, objs...)
	rec := apiPost(t, r, "/api/v1/namespaces/default/deployments/web-deploy/rollback", `{"revision":1}`)
	// May succeed or pass through impersonation path
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestRollbackDeployment_NoRevision(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPost(t, r, "/api/v1/namespaces/default/deployments/web-deploy/rollback", `{}`)
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestRollbackDeployment_NotFound(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t)
	rec := apiPost(t, r, "/api/v1/namespaces/default/deployments/nonexistent/rollback", `{"revision":1}`)
	if rec.Code == http.StatusOK {
		t.Error("expected error")
	}
}

// cluster_handlers.go

func TestClusterInfo(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiGet(t, r, "/api/v1/cluster/info")
	if rec.Code >= 500 {
		t.Errorf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestClusterHealth(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiGet(t, r, "/api/v1/cluster/health")
	if rec.Code >= 500 {
		t.Errorf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestListAPIResources(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t)
	rec := apiGet(t, r, "/api/v1/resources")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}
}

func TestListAPIGroups(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t)
	rec := apiGet(t, r, "/api/v1/resources/groups")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}
}

func TestCordonNode(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPost(t, r, "/api/v1/nodes/node-1/cordon", "")
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestUncordonNode(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPost(t, r, "/api/v1/nodes/node-1/uncordon", "")
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestDrainNode(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPost(t, r, "/api/v1/nodes/node-1/drain", "")
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestCancelDrain(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiDelete(t, r, "/api/v1/nodes/node-1/drain")
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestAddTaint(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPost(t, r, "/api/v1/nodes/node-1/taint", `{"key":"dedicated","value":"gpu","effect":"NoSchedule"}`)
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestRemoveTaint(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiDelete(t, r, "/api/v1/nodes/node-1/taint/dedicated")
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestNodeShell(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPost(t, r, "/api/v1/nodes/node-1/shell", `{"image":"busybox"}`)
	// Will likely fail due to SAR check but exercises handler code
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

// handlers_helpers.go - formatResourceError

func TestFormatResourceError_ThroughRouter(t *testing.T) {
	t.Parallel()
	h, r := testAPIRouter(t, richTestObjects()...)

	// We test formatResourceError indirectly by hitting endpoints that trigger it.
	// Try to get a non-existent resource.
	rec := apiGet(t, r, "/api/v1/namespaces/default/pods/nonexistent")
	if rec.Code != http.StatusNotFound {
		t.Logf("GET nonexistent pod: status=%d (expected 404)", rec.Code)
	}

	// Test validation errors
	_ = h // suppress unused
	rec = apiGet(t, r, "/api/v1/namespaces/default/pods/invalid..name")
	if rec.Code == http.StatusOK {
		t.Error("expected error for invalid pod name")
	}
}

func TestFormatResourceError_Direct(t *testing.T) {
	t.Parallel()

	errors := []error{
		apierrors.NewNotFound(schema.GroupResource{Resource: "pods"}, "test"),
		apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, "test", fmt.Errorf("access denied")),
		apierrors.NewUnauthorized("not authenticated"),
		apierrors.NewConflict(schema.GroupResource{Resource: "deployments"}, "test", fmt.Errorf("conflict")),
		apierrors.NewAlreadyExists(schema.GroupResource{Resource: "services"}, "test"),
		apierrors.NewTimeoutError("timeout", 5),
		apierrors.NewTooManyRequestsError("slow down"),
		apierrors.NewServiceUnavailable("unavailable"),
		apierrors.NewResourceExpired("gone"),
		apierrors.NewMethodNotSupported(schema.GroupResource{Resource: "pods"}, "PATCH"),
		fmt.Errorf("connection refused"),
		fmt.Errorf("unknown error"),
	}
	for i, err := range errors {
		t.Run(fmt.Sprintf("error_%d", i), func(t *testing.T) {
			w := httptest.NewRecorder()
			r := httptest.NewRequest(http.MethodGet, "/test", nil)
			formatResourceError(w, r, err, "pods", "test-pod")
			if w.Code == 0 {
				t.Error("expected non-zero status")
			}
		})
	}
}

// events.go - event filters

func TestEvents_WithFilters(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	filters := []string{
		"/api/v1/events",
		"/api/v1/events?type=Normal",
		"/api/v1/events?type=Warning",
		"/api/v1/events?reason=Pulled",
		"/api/v1/events?involvedKind=Pod",
		"/api/v1/events?severity=low",
		"/api/v1/namespaces/default/events",
		"/api/v1/namespaces/default/events?type=Normal",
		"/api/v1/namespaces/default/events?reason=Pulled",
	}
	for _, ep := range filters {
		t.Run(ep, func(t *testing.T) {
			rec := apiGet(t, r, ep)
			if rec.Code >= 500 {
				t.Errorf("GET %s: status=%d body=%s", ep, rec.Code, rec.Body.String())
			}
		})
	}
}

// context.go

func TestContexts(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t)

	rec := apiGet(t, r, "/api/v1/contexts")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}
}

func TestSwitchContext(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t)
	rec := apiPut(t, r, "/api/v1/contexts/test-context/switch", "")
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestRBAC_Endpoints(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	endpoints := []string{
		"/api/v1/rbac/roles",
		"/api/v1/rbac/bindings",
		"/api/v1/rbac/matrix/alice",
	}
	for _, ep := range endpoints {
		t.Run(ep, func(t *testing.T) {
			rec := apiGet(t, r, ep)
			if rec.Code >= 500 {
				t.Errorf("GET %s: status=%d", ep, rec.Code)
			}
		})
	}
}

func TestAuthz_CanI(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPost(t, r, "/api/v1/authz/can-i", `{"verb":"get","resource":"pods","namespace":"default"}`)
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestAuthz_WhoAmI(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiGet(t, r, "/api/v1/authz/whoami")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}
}

// PatchMetadata

func TestPatchMetadata(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	body := `{"labels":{"env":"staging"},"annotations":{"note":"test"}}`
	cases := []string{
		"/api/v1/namespaces/default/deployments/web-deploy/metadata",
		"/api/v1/namespaces/default/pods/web-pod/metadata",
		"/api/v1/namespaces/default/services/web-svc/metadata",
	}
	for _, path := range cases {
		t.Run(path, func(t *testing.T) {
			rec := apiPatch(t, r, path, body)
			if rec.Code == http.StatusMethodNotAllowed {
				t.Errorf("PATCH %s: 405", path)
			}
		})
	}
}

func TestPatchClusterMetadata(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	body := `{"labels":{"env":"prod"}}`
	rec := apiPatch(t, r, "/api/v1/nodes/node-1/metadata", body)
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestSearch_WithEngine(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPost(t, r, "/api/v1/search", `{"query":"web"}`)
	if rec.Code >= 500 {
		t.Errorf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestPodLogs(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiGet(t, r, "/api/v1/namespaces/default/pods/web-pod/log?container=nginx")
	// Will likely fail (pod not running in fake) but covers handler code
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestPortForwards(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t)
	rec := apiGet(t, r, "/api/v1/portforwards")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}
}

func TestDebugPod(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiPost(t, r, "/api/v1/namespaces/default/pods/web-pod/debug", `{"image":"busybox"}`)
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestHPAs_Namespaced(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiGet(t, r, "/api/v1/namespaces/default/horizontalpodautoscalers")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}
}

func TestPDBs_Namespaced(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiGet(t, r, "/api/v1/namespaces/default/poddisruptionbudgets")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}
}

// Sub-handler GET endpoints that need seeded data

func TestSubHandlers_SeededData(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	tests := []struct {
		path string
		want int
	}{
		{"/api/v1/xray/namespaces/default/deployments/web-deploy", http.StatusOK},
		{"/api/v1/security/netpol-coverage", http.StatusOK},
		{"/api/v1/timeline", http.StatusOK},
		{"/api/v1/connect/methods", http.StatusOK},
		// No discovery or metrics source in the test router.
		{"/api/v1/metrics/namespaces/default/pods", http.StatusServiceUnavailable},
	}
	for _, tt := range tests {
		t.Run(tt.path, func(t *testing.T) {
			requireStatus(t, apiGet(t, r, tt.path), tt.want)
		})
	}
}

// jsonStr marshals a string as a JSON string value.
func jsonStr(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// More sub-handler endpoints with mutations

func TestDriftPolicies_CRUD(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t)

	// List
	rec := apiGet(t, r, "/api/v1/drift/policies")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}

	// Create
	rec = apiPost(t, r, "/api/v1/drift/policies", `{"name":"p1","resource":"deployments","namespace":"default","schedule":"@hourly"}`)
	_ = rec

	// Results
	rec = apiGet(t, r, "/api/v1/drift/results")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}
}

func TestGitOps_Providers(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t)
	rec := apiGet(t, r, "/api/v1/gitops/providers")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}
}

func TestFileTransfer(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	// A download needs a container name.
	requireStatus(t, apiGet(t, r, "/api/v1/namespaces/default/pods/web-pod/files/download?path=/tmp/test"), http.StatusBadRequest)
}

func TestNodeAllocation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	rec := apiGet(t, r, "/api/v1/nodes/node-1/allocation")
	if rec.Code == http.StatusMethodNotAllowed {
		t.Error("405")
	}
}

func TestRollouts(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t)
	rec := apiGet(t, r, "/api/v1/rollouts")
	requireStatus(t, rec, http.StatusOK)
}

func TestHPAsFallback(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)
	// Test HPA list with v2/v1 fallback
	rec := apiGet(t, r, "/api/v1/horizontalpodautoscalers")
	if rec.Code >= 500 {
		t.Errorf("status=%d", rec.Code)
	}
}

// CSIDriver endpoints

func TestInvalidResourceNames(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	invalidNames := []string{
		"has%20spaces",
		strings.Repeat("a", 300),
	}
	for _, name := range invalidNames {
		t.Run(name[:min(len(name), 20)], func(t *testing.T) {
			rec := apiGet(t, r, "/api/v1/namespaces/default/pods/"+name)
			if rec.Code == http.StatusOK {
				t.Error("expected error for invalid name")
			}
		})
	}
}

func TestInvalidNamespace(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, richTestObjects()...)

	requireStatus(t, apiGet(t, r, "/api/v1/namespaces/has%20spaces/pods"), http.StatusBadRequest)
	requireStatus(t, apiGet(t, r, "/api/v1/namespaces/"+strings.Repeat("x", 300)+"/pods"), http.StatusBadRequest)
}
