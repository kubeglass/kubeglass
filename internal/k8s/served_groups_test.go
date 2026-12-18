// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"errors"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	fakediscovery "k8s.io/client-go/discovery/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func TestServedGroups(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset()
	cs.Resources = []*metav1.APIResourceList{
		{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "pods"}}},
		{GroupVersion: "cert-manager.io/v1", APIResources: []metav1.APIResource{{Name: "certificates"}}},
	}
	groups, err := ServedGroups(cs.Discovery())
	if err != nil || !groups["cert-manager.io"] || groups["argoproj.io"] {
		t.Fatalf("groups %v, %v: want cert-manager.io and not argoproj.io", groups, err)
	}

	cs.Discovery().(*fakediscovery.FakeDiscovery).PrependReactor("get", "group", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("unreachable")
	})
	if _, err := ServedGroups(cs.Discovery()); err == nil {
		t.Error("an unreachable API server should be an error")
	}
}
