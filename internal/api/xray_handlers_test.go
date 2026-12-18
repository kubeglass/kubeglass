// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"testing"

	discoveryv1 "k8s.io/api/discovery/v1"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	fake "k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

func xrayHandler(t *testing.T, objs ...runtime.Object) (*XrayHandler, *http.ServeMux) {
	t.Helper()
	cs := fake.NewSimpleClientset(objs...)
	km := k8s.NewTestKubeManager(cs, nil)
	h := NewXrayHandler(km)
	router := http.NewServeMux()
	api := router
	h.RegisterRoutes(api)
	return h, router
}

// Namespaced xray tests

func TestXrayNamespacedPod(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "nginx-abc-123", Namespace: "default", Labels: map[string]string{"app": "nginx"}},
			Spec: corev1.PodSpec{
				Containers:    []corev1.Container{{Name: "app", Image: "nginx:1.25"}},
				Volumes:       []corev1.Volume{{Name: "data", VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{LocalObjectReference: corev1.LocalObjectReference{Name: "my-cm"}}}}},
				NodeName:      "node1",
				RestartPolicy: corev1.RestartPolicyAlways,
			},
			Status: corev1.PodStatus{Phase: corev1.PodRunning},
		},
		&corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "my-cm", Namespace: "default"}},
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node1"}},
	}
	_, router := xrayHandler(t, objs...)
	rec := apiGet(t, router, "/api/v1/xray/namespaces/default/pods/nginx-abc-123")
	requireStatus(t, rec, http.StatusOK)

	var resp Response
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("decode error: %v", err)
	}
}

func TestXrayNamespacedDeployment(t *testing.T) {
	t.Parallel()
	replicas := int32(2)
	objs := []runtime.Object{
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default"},
			Spec: appsv1.DeploymentSpec{
				Replicas: &replicas,
				Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "web"}},
				Template: corev1.PodTemplateSpec{
					ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "web"}},
					Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app", Image: "nginx:1.25"}}},
				},
			},
		},
		&appsv1.ReplicaSet{
			ObjectMeta: metav1.ObjectMeta{
				Name: "web-abc", Namespace: "default",
				Labels:          map[string]string{"app": "web"},
				OwnerReferences: []metav1.OwnerReference{{Kind: "Deployment", Name: "web"}},
			},
			Spec: appsv1.ReplicaSetSpec{
				Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "web"}},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: "web-abc-1", Namespace: "default",
				Labels:          map[string]string{"app": "web"},
				OwnerReferences: []metav1.OwnerReference{{Kind: "ReplicaSet", Name: "web-abc"}},
			},
			Status: corev1.PodStatus{Phase: corev1.PodRunning},
		},
		&corev1.Service{
			ObjectMeta: metav1.ObjectMeta{Name: "web-svc", Namespace: "default"},
			Spec: corev1.ServiceSpec{
				Selector: map[string]string{"app": "web"},
			},
		},
	}
	_, router := xrayHandler(t, objs...)
	rec := apiGet(t, router, "/api/v1/xray/namespaces/default/deployments/web")
	requireStatus(t, rec, http.StatusOK)
}

func TestXrayNamespacedService(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Service{
			ObjectMeta: metav1.ObjectMeta{Name: "my-svc", Namespace: "default"},
			Spec: corev1.ServiceSpec{
				Selector: map[string]string{"app": "web"},
				Ports:    []corev1.ServicePort{{Port: 80}},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: "default", Labels: map[string]string{"app": "web"}},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		},
		&discoveryv1.EndpointSlice{
			ObjectMeta:  metav1.ObjectMeta{Name: "my-svc-abc", Namespace: "default", Labels: map[string]string{discoveryv1.LabelServiceName: "my-svc"}},
			AddressType: discoveryv1.AddressTypeIPv4,
			Endpoints:   []discoveryv1.Endpoint{{Addresses: []string{"10.0.0.9"}}},
		},
	}
	_, router := xrayHandler(t, objs...)
	rec := apiGet(t, router, "/api/v1/xray/namespaces/default/services/my-svc")
	requireStatus(t, rec, http.StatusOK)
}

func TestXrayNamespacedStatefulSet(t *testing.T) {
	t.Parallel()
	replicas := int32(1)
	objs := []runtime.Object{
		&appsv1.StatefulSet{
			ObjectMeta: metav1.ObjectMeta{Name: "redis", Namespace: "default"},
			Spec: appsv1.StatefulSetSpec{
				Replicas: &replicas,
				Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "redis"}},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: "redis-0", Namespace: "default",
				Labels:          map[string]string{"app": "redis"},
				OwnerReferences: []metav1.OwnerReference{{Kind: "StatefulSet", Name: "redis"}},
			},
			Status: corev1.PodStatus{Phase: corev1.PodRunning},
		},
	}
	_, router := xrayHandler(t, objs...)
	rec := apiGet(t, router, "/api/v1/xray/namespaces/default/statefulsets/redis")
	requireStatus(t, rec, http.StatusOK)
}

func TestXrayNamespacedDaemonSet(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&appsv1.DaemonSet{
			ObjectMeta: metav1.ObjectMeta{Name: "fluentd", Namespace: "kube-system"},
			Spec: appsv1.DaemonSetSpec{
				Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "fluentd"}},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: "fluentd-abc", Namespace: "kube-system",
				Labels:          map[string]string{"app": "fluentd"},
				OwnerReferences: []metav1.OwnerReference{{Kind: "DaemonSet", Name: "fluentd"}},
			},
			Status: corev1.PodStatus{Phase: corev1.PodRunning},
		},
	}
	_, router := xrayHandler(t, objs...)
	rec := apiGet(t, router, "/api/v1/xray/namespaces/kube-system/daemonsets/fluentd")
	requireStatus(t, rec, http.StatusOK)
}

func TestXrayNamespacedReplicaSet(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&appsv1.ReplicaSet{
			ObjectMeta: metav1.ObjectMeta{Name: "web-abc", Namespace: "default"},
			Spec: appsv1.ReplicaSetSpec{
				Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "web"}},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: "web-abc-1", Namespace: "default",
				Labels:          map[string]string{"app": "web"},
				OwnerReferences: []metav1.OwnerReference{{Kind: "ReplicaSet", Name: "web-abc"}},
			},
			Status: corev1.PodStatus{Phase: corev1.PodRunning},
		},
	}
	_, router := xrayHandler(t, objs...)
	rec := apiGet(t, router, "/api/v1/xray/namespaces/default/replicasets/web-abc")
	requireStatus(t, rec, http.StatusOK)
}

func TestXrayNamespacedPVC(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.PersistentVolumeClaim{
			ObjectMeta: metav1.ObjectMeta{Name: "data-pvc", Namespace: "default"},
			Spec:       corev1.PersistentVolumeClaimSpec{VolumeName: "pv-1"},
			Status:     corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimBound},
		},
		&corev1.PersistentVolume{
			ObjectMeta: metav1.ObjectMeta{Name: "pv-1"},
		},
	}
	_, router := xrayHandler(t, objs...)
	rec := apiGet(t, router, "/api/v1/xray/namespaces/default/persistentvolumeclaims/data-pvc")
	requireStatus(t, rec, http.StatusOK)
}

// Cluster-scoped xray tests

func TestXrayClusterNode(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{Name: "node1"},
			Status: corev1.NodeStatus{
				Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionTrue}},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "p1", Namespace: "default"},
			Spec:       corev1.PodSpec{NodeName: "node1"},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		},
	}
	_, router := xrayHandler(t, objs...)
	rec := apiGet(t, router, "/api/v1/xray/nodes/node1")
	requireStatus(t, rec, http.StatusOK)
}

func TestXrayClusterUnknownResource(t *testing.T) {
	t.Parallel()
	_, router := xrayHandler(t)
	rec := apiGet(t, router, "/api/v1/xray/customresources/my-cr")
	requireStatus(t, rec, http.StatusOK) // Returns root node only
}

// Xray not found tests

func TestXrayNotFound(t *testing.T) {
	t.Parallel()
	_, router := xrayHandler(t)
	rec := apiGet(t, router, "/api/v1/xray/namespaces/default/deployments/nonexistent")
	requireStatus(t, rec, http.StatusNotFound)
}

// An object the user may not read answers 403, as reading it does, not
// a failure to build its tree (which the page retried).
func TestXrayOfAnObjectTheUserMayNotRead(t *testing.T) {
	t.Parallel()
	h, router := xrayHandler(t)
	h.kubeManager.Clientset().(*fake.Clientset).PrependReactor("get", "*", func(a ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: a.GetResource().Resource}, "web", errors.New(`User "viewer" cannot get resource`))
	})
	for _, path := range []string{"/api/v1/xray/namespaces/default/pods/web", "/api/v1/xray/nodes/node-1"} {
		rec := apiGet(t, router, path)
		var body struct{ Error string }
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		if rec.Code != http.StatusForbidden || body.Error != ErrCodeForbidden {
			t.Errorf("%s: %d %s", path, rec.Code, rec.Body)
		}
	}
}

// A StatefulSet whose ordinals start at 1 has claims from 1 to its
// replicas; one left from an ordinal it no longer runs isn't its claim.
func TestXrayStatefulSetClaimsFollowItsOrdinals(t *testing.T) {
	t.Parallel()
	claim := func(name string) *corev1.PersistentVolumeClaim {
		return &corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "default"}, Status: corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimBound}}
	}
	objs := []runtime.Object{
		&appsv1.StatefulSet{
			ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "default"},
			Spec: appsv1.StatefulSetSpec{
				Replicas:             ptr.To(int32(2)),
				Ordinals:             &appsv1.StatefulSetOrdinals{Start: 1},
				VolumeClaimTemplates: []corev1.PersistentVolumeClaim{{ObjectMeta: metav1.ObjectMeta{Name: "data"}}},
			},
		},
		claim("data-db-0"), claim("data-db-1"), claim("data-db-2"), claim("other"),
	}
	h, router := xrayHandler(t, objs...)
	rec := apiGet(t, router, "/api/v1/xray/namespaces/default/statefulsets/db")
	requireStatus(t, rec, http.StatusOK)
	var tree XrayNode
	decodeAPIResponse(t, rec, &tree)
	var got []string
	for _, c := range tree.Children {
		if c.Kind == "PersistentVolumeClaim" {
			got = append(got, c.Name)
		}
	}
	if !slices.Equal(got, []string{"data-db-1", "data-db-2"}) {
		t.Fatalf("claims %v", got)
	}
	// One list, not a get per ordinal.
	gets := 0
	for _, a := range h.kubeManager.Clientset().(*fake.Clientset).Actions() {
		if a.GetResource().Resource == "persistentvolumeclaims" && a.GetVerb() == "get" {
			gets++
		}
	}
	if gets != 0 {
		t.Fatalf("%d gets of claims", gets)
	}
}

// Someone who may get claims but not list them sees the StatefulSet's
// claims, got one by one.
func TestXrayStatefulSetClaimsWithoutList(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&appsv1.StatefulSet{
			ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "default"},
			Spec: appsv1.StatefulSetSpec{
				Replicas:             ptr.To(int32(2)),
				VolumeClaimTemplates: []corev1.PersistentVolumeClaim{{ObjectMeta: metav1.ObjectMeta{Name: "data"}}},
			},
		},
		&corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{Name: "data-db-0", Namespace: "default"}},
		&corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{Name: "data-db-1", Namespace: "default"}},
	}
	h, router := xrayHandler(t, objs...)
	h.kubeManager.Clientset().(*fake.Clientset).PrependReactor("list", "persistentvolumeclaims", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "persistentvolumeclaims"}, "", errors.New("may not list"))
	})
	rec := apiGet(t, router, "/api/v1/xray/namespaces/default/statefulsets/db")
	requireStatus(t, rec, http.StatusOK)
	var tree XrayNode
	decodeAPIResponse(t, rec, &tree)
	var got []string
	for _, c := range tree.Children {
		if c.Kind == "PersistentVolumeClaim" {
			got = append(got, c.Name)
		}
	}
	if !slices.Equal(got, []string{"data-db-0", "data-db-1"}) {
		t.Fatalf("claims %v", got)
	}
}

// A custom resource whose plural is a built-in one (Knative's services in
// serving.knative.dev) got the tree of the core Service of its name, which
// Knative creates. With ?group= the built-in tree is only for its own group.
func TestXrayOfACustomResourceWithABuiltInPlural(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Service{
			ObjectMeta: metav1.ObjectMeta{Name: "hello", Namespace: "default"},
			Spec:       corev1.ServiceSpec{Selector: map[string]string{"app": "hello"}},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "hello-1", Namespace: "default", Labels: map[string]string{"app": "hello"}},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		},
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "hello", Namespace: "default"}},
	}
	_, router := xrayHandler(t, objs...)
	tree := func(path string) XrayNode {
		t.Helper()
		rec := apiGet(t, router, path)
		requireStatus(t, rec, http.StatusOK)
		var resp struct {
			Data XrayNode `json:"data"`
		}
		if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
			t.Fatalf("decode: %v", err)
		}
		return resp.Data
	}
	for _, path := range []string{
		"/api/v1/xray/namespaces/default/services/hello?group=serving.knative.dev",
		"/api/v1/xray/namespaces/default/deployments/hello?group=example.com",
	} {
		if got := tree(path); len(got.Children) != 0 || got.Name != "hello" || got.Relationship != "self" {
			t.Errorf("%s: want the object alone, got %+v", path, got)
		}
	}
	if got := tree("/api/v1/xray/namespaces/default/services/hello?group="); len(got.Children) == 0 {
		t.Errorf("the core Service's tree: want its pods, got %+v", got)
	}
	if got := tree("/api/v1/xray/namespaces/default/services/hello"); len(got.Children) == 0 {
		t.Errorf("without ?group=, the built-in tree as before: got %+v", got)
	}
	if got := tree("/api/v1/xray/namespaces/default/deployments/hello?group=apps"); got.Kind != "Deployment" {
		t.Errorf("the Deployment's tree: got %+v", got)
	}
}
