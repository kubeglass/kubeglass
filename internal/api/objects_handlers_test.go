// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	storagev1 "k8s.io/api/storage/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/status"
)

func objectsFixtures() []runtime.Object {
	return []runtime.Object{
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "dep-web", Generation: 1},
			Spec:       appsv1.DeploymentSpec{Replicas: ptr.To[int32](0)},
			Status:     appsv1.DeploymentStatus{ObservedGeneration: 1},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: "shop", UID: "pod-web-1"},
			Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}},
			Status: corev1.PodStatus{
				Phase: corev1.PodRunning,
				ContainerStatuses: []corev1.ContainerStatus{{
					Name: "app", RestartCount: 4,
					State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}},
				}},
			},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "shop", UID: "secret-db"},
			Data:       map[string][]byte{"password": []byte("hunter2")},
		},
	}
}

func decodeObjects(t *testing.T, body []byte) ObjectsResponse {
	t.Helper()
	var out ObjectsResponse
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decode: %v\n%s", err, body)
	}
	return out
}

func TestListObjectsSummaries(t *testing.T) {
	for _, cached := range []bool{true, false} {
		name := "dynamic client"
		if cached {
			name = "informer cache"
		}
		t.Run(name, func(t *testing.T) {
			h, router := testAPIRouter(t, objectsFixtures()...)
			if !cached {
				k8s.DisableListCacheForTest(h.kubeManager)
			}

			rec := apiGet(t, router, "/api/v1/objects/_core/v1/pods?namespace=shop")
			if rec.Code != http.StatusOK {
				t.Fatalf("pods: %d %s", rec.Code, rec.Body)
			}
			out := decodeObjects(t, rec.Body.Bytes())
			if len(out.Data) != 1 {
				t.Fatalf("pods = %d, want 1", len(out.Data))
			}
			got := out.Summaries["pod-web-1"]
			want := status.Summary{Tone: status.ToneError, State: "CrashLoopBackOff", Ready: "0/1", Restarts: 4, Problem: "CrashLoop", Container: "app"}
			if got.Tone != want.Tone || got.State != want.State || got.Ready != want.Ready || got.Restarts != want.Restarts || got.Problem != want.Problem || got.Container != want.Container {
				t.Errorf("pod summary = %+v, want %+v", got, want)
			}
			obj, _ := out.Data[0].(map[string]any)
			if obj["kind"] != "Pod" || obj["apiVersion"] != "v1" {
				t.Errorf("pod kind/apiVersion = %v/%v", obj["kind"], obj["apiVersion"])
			}

			rec = apiGet(t, router, "/api/v1/objects/apps/v1/deployments?namespace=shop")
			out = decodeObjects(t, rec.Body.Bytes())
			if s := out.Summaries["dep-web"]; s.State != "ScaledDown" || s.Tone != status.ToneNeutral {
				t.Errorf("deployment summary = %+v", s)
			}

			rec = apiGet(t, router, "/api/v1/objects/_core/v1/secrets?namespace=shop")
			out = decodeObjects(t, rec.Body.Bytes())
			if len(out.Data) != 1 {
				t.Fatalf("secrets = %d, want 1", len(out.Data))
			}
			secret, _ := out.Data[0].(map[string]any)
			data, _ := secret["data"].(map[string]any)
			if v, ok := data["password"]; !ok || v != "" {
				t.Errorf("secret value = %v (present %v), want the key with an empty value", v, ok)
			}
		})
	}
}

func TestListObjectsRejectsBadPaths(t *testing.T) {
	_, router := testAPIRouter(t)
	if rec := apiGet(t, router, "/api/v1/objects/apps/v1/Bad_Resource"); rec.Code != http.StatusBadRequest {
		t.Errorf("bad resource: %d", rec.Code)
	}
	if rec := apiGet(t, router, "/api/v1/objects/_core/v1/pods?namespace=Not_A_Namespace"); rec.Code != http.StatusBadRequest {
		t.Errorf("bad namespace: %d", rec.Code)
	}
}

func TestGetAnyResourceHasSummary(t *testing.T) {
	_, router := testAPIRouter(t, objectsFixtures()...)
	rec := apiGet(t, router, "/api/v1/namespaces/shop/pods/web-1")
	if rec.Code != http.StatusOK {
		t.Fatalf("get: %d %s", rec.Code, rec.Body)
	}
	var out ObjectResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.Data["kind"] != "Pod" || out.Summary.Problem != "CrashLoop" || out.Summary.Tone != status.ToneError {
		t.Errorf("got %v with summary %+v", out.Data["kind"], out.Summary)
	}
}

// A list names its objects (listVersion), so the watch that follows can
// leave out the snapshot: the fingerprint of the objects at their versions,
// and from the API server the list's resource version too.
func TestListObjectsListVersion(t *testing.T) {
	for _, cached := range []bool{true, false} {
		name := "dynamic client"
		if cached {
			name = "informer cache"
		}
		t.Run(name, func(t *testing.T) {
			h, router := testAPIRouter(t, objectsFixtures()...)
			if !cached {
				k8s.DisableListCacheForTest(h.kubeManager)
			}
			rec := apiGet(t, router, "/api/v1/objects/_core/v1/pods?namespace=shop")
			out := decodeObjects(t, rec.Body.Bytes())
			v := k8s.ParseListVersion(out.ListVersion)
			var want k8s.ListFingerprint
			for _, item := range out.Data {
				meta, _ := item.(map[string]any)["metadata"].(map[string]any)
				uid, _ := meta["uid"].(string)
				rv, _ := meta["resourceVersion"].(string)
				want.Add(uid, rv)
			}
			if v.Fingerprint == "" || v.Fingerprint != want.Sum() {
				t.Errorf("listVersion %q, want the fingerprint of the objects %s", out.ListVersion, want.Sum())
			}
		})
	}
}

// The claims list says a claim of a class that binds on first consumer
// waits for its pod, as Problems does, rather than that it failed.
func TestListObjectsClaimWaitingForItsPod(t *testing.T) {
	mode := storagev1.VolumeBindingWaitForFirstConsumer
	class := &storagev1.StorageClass{ObjectMeta: metav1.ObjectMeta{Name: "local-path"}, Provisioner: "rancher.io/local-path", VolumeBindingMode: &mode}
	claim := &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{Name: "data", Namespace: "shop", UID: "pvc-data", CreationTimestamp: metav1.NewTime(time.Now().Add(-10 * time.Minute))},
		Spec:       corev1.PersistentVolumeClaimSpec{StorageClassName: ptr.To("local-path")},
		Status:     corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimPending},
	}
	_, router := testAPIRouter(t, class, claim)
	rec := apiGet(t, router, "/api/v1/objects/_core/v1/persistentvolumeclaims?namespace=shop")
	if rec.Code != http.StatusOK {
		t.Fatalf("claims: %d %s", rec.Code, rec.Body)
	}
	if s := decodeObjects(t, rec.Body.Bytes()).Summaries["pvc-data"]; s.Tone != status.ToneNeutral || s.Problem != "" {
		t.Errorf("claim summary = %+v, want neutral with no problem", s)
	}
}

// The Deployments list dates a shortfall after the rollout from the pods
// that aren't ready, and past the progress deadline calls it an error:
// it read Progressing for as long as it stayed short.
func TestListObjectsDeploymentShortPastItsDeadline(t *testing.T) {
	labels := map[string]string{"app": "web"}
	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "deploy-web", Generation: 2},
		Spec:       appsv1.DeploymentSpec{Replicas: ptr.To[int32](3), Selector: &metav1.LabelSelector{MatchLabels: labels}},
		Status: appsv1.DeploymentStatus{
			ObservedGeneration: 2, Replicas: 3, UpdatedReplicas: 3, ReadyReplicas: 2, AvailableReplicas: 2,
			Conditions: []appsv1.DeploymentCondition{
				{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue, LastTransitionTime: metav1.NewTime(time.Now().Add(-48 * time.Hour))},
				{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionTrue, Reason: "NewReplicaSetAvailable", LastUpdateTime: metav1.NewTime(time.Now().Add(-48 * time.Hour))},
			},
		},
	}
	pod := func(name string, age time.Duration, ready bool) *corev1.Pod {
		cond := corev1.ConditionFalse
		if ready {
			cond = corev1.ConditionTrue
		}
		return &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: name, Namespace: "shop", Labels: labels, CreationTimestamp: metav1.NewTime(time.Now().Add(-age)),
				OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "ReplicaSet", Name: "web-abc", UID: "rs-web", Controller: ptr.To(true)}},
			},
			Status: corev1.PodStatus{Phase: corev1.PodRunning, Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: cond}}},
		}
	}
	rs := &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
		Name: "web-abc", Namespace: "shop", UID: "rs-web",
		OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", UID: "deploy-web", Controller: ptr.To(true)}},
	}}
	_, router := testAPIRouter(t, deploy, rs, pod("web-a", 48*time.Hour, true), pod("web-b", 48*time.Hour, true), pod("web-c", 20*time.Minute, false))
	rec := apiGet(t, router, "/api/v1/objects/apps/v1/deployments?namespace=shop")
	if rec.Code != http.StatusOK {
		t.Fatalf("deployments: %d %s", rec.Code, rec.Body)
	}
	if s := decodeObjects(t, rec.Body.Bytes()).Summaries["deploy-web"]; s.Tone != status.ToneError || s.Problem != status.Unavailable || s.Since == "" {
		t.Errorf("deployment summary = %+v, want an error, Unavailable, dated from its pod that isn't ready", s)
	}
}

// Search sums up what it finds as the lists do: a claim waiting for its
// first pod isn't a problem there either.
func TestSearchClaimWaitingForItsPod(t *testing.T) {
	mode := storagev1.VolumeBindingWaitForFirstConsumer
	class := &storagev1.StorageClass{ObjectMeta: metav1.ObjectMeta{Name: "local-path"}, Provisioner: "rancher.io/local-path", VolumeBindingMode: &mode}
	claim := &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{Name: "data-waiting", Namespace: "shop", UID: "pvc-data", CreationTimestamp: metav1.NewTime(time.Now().Add(-10 * time.Minute))},
		Spec:       corev1.PersistentVolumeClaimSpec{StorageClassName: ptr.To("local-path")},
		Status:     corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimPending},
	}
	_, router := testAPIRouter(t, class, claim)
	rec := apiPost(t, router, "/api/v1/search", `{"query":"data-waiting"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("search: %d %s", rec.Code, rec.Body)
	}
	var res struct{ Data []SearchResult }
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if len(res.Data) == 0 || res.Data[0].Resource == nil {
		t.Fatalf("results = %+v, want the claim", res.Data)
	}
	if s := res.Data[0].Resource.Summary; s.Tone != status.ToneNeutral || s.Problem != "" {
		t.Errorf("claim summary = %+v, want neutral with no problem", s)
	}
}
