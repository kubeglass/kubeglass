// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func TestEvictPod(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t, &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: "shop"}})
	cs := h.kubeManager.Clientset().(*fake.Clientset)
	var evicted []string
	cs.PrependReactor("create", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if a.GetSubresource() != "eviction" {
			return false, nil, nil
		}
		name := a.(k8stesting.CreateAction).GetObject().(metav1.Object).GetName()
		if name == "guarded" {
			return true, nil, apierrors.NewTooManyRequests("Cannot evict pod as it would violate the pod's disruption budget.", 0)
		}
		evicted = append(evicted, a.GetNamespace()+"/"+name)
		return true, nil, nil
	})

	requireStatus(t, apiPost(t, router, "/api/v1/namespaces/shop/pods/web-1/eviction", ""), http.StatusAccepted)
	if len(evicted) != 1 || evicted[0] != "shop/web-1" {
		t.Errorf("evicted %v, want [shop/web-1] through the Eviction API", evicted)
	}

	rec := apiPost(t, router, "/api/v1/namespaces/shop/pods/guarded/eviction", "")
	requireStatus(t, rec, http.StatusTooManyRequests)
	var body struct {
		Error   string `json:"error"`
		Message string `json:"message"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if body.Error != ErrCodeEvictionBlocked || !strings.Contains(body.Message, "disruption budget") {
		t.Errorf("blocked eviction = %+v, want %s with the budget's reason", body, ErrCodeEvictionBlocked)
	}

	requireStatus(t, apiPost(t, router, "/api/v1/namespaces/Bad_NS/pods/web-1/eviction", ""), http.StatusBadRequest)
}
