// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	autoscalingv1 "k8s.io/api/autoscaling/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
)

// A scale goes through the scale subresource, as kubectl scale does, so a
// user allowed only to update <kind>/scale (what the UI checks) may scale,
// and nothing else of the object is sent.
func TestScale_UsesTheScaleSubresource(t *testing.T) {
	t.Parallel()
	for _, resource := range []string{"deployments", "statefulsets", "replicasets"} {
		objs := []runtime.Object{
			&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop"}},
			&appsv1.StatefulSet{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop"}},
			&appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop"}},
		}
		h, r := testFullAPIRouter(t, objs...)
		cs, ok := h.kubeManager.Clientset().(*fake.Clientset)
		if !ok {
			t.Fatal("expected fake clientset")
		}
		var got []string
		var replicas int32 = -1
		cs.PrependReactor("*", resource, func(a ktesting.Action) (bool, runtime.Object, error) {
			got = append(got, a.GetVerb()+" "+a.GetSubresource())
			if u, ok := a.(ktesting.UpdateAction); ok && a.GetSubresource() == "scale" {
				if s, ok := u.GetObject().(*autoscalingv1.Scale); ok {
					replicas = s.Spec.Replicas
					return true, s, nil
				}
			}
			return false, nil, nil
		})
		rec := apiPut(t, r, "/api/v1/namespaces/shop/"+resource+"/web/scale", `{"replicas":4}`)
		requireStatus(t, rec, http.StatusOK)
		if len(got) != 1 || got[0] != "update scale" || replicas != 4 {
			t.Errorf("%s: calls %v, replicas %d; want one update of the scale subresource to 4", resource, got, replicas)
		}
	}
}
