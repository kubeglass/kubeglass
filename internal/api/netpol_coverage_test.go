// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

func netpolPod(ns, name string, hostNetwork bool) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: name, Labels: map[string]string{"app": name}},
		Spec:       corev1.PodSpec{HostNetwork: hostNetwork},
		Status:     corev1.PodStatus{Phase: corev1.PodRunning},
	}
}

func netpol(ns, name string, types ...networkingv1.PolicyType) *networkingv1.NetworkPolicy {
	return &networkingv1.NetworkPolicy{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: name},
		Spec:       networkingv1.NetworkPolicySpec{PolicyTypes: types},
	}
}

// netpolAnswer is the coverage report as the assistant's tool reads it.
type netpolAnswer struct {
	TotalPods          int `json:"totalPods"`
	CoveredPods        int `json:"coveredPods"`
	EgressCoveredPods  int `json:"egressCoveredPods"`
	HostNetworkPods    int `json:"hostNetworkPods"`
	NamespaceSummaries []NamespaceCoverage
	UncoveredWorkloads []UncoveredWorkload
}

func getCoverage(t *testing.T, cs *fake.Clientset, want int) netpolAnswer {
	t.Helper()
	router := http.NewServeMux()
	NewNetpolCoverageHandler(k8s.NewTestKubeManager(cs, nil)).RegisterRoutes(router)
	rec := apiGet(t, router, "/api/v1/security/netpol-coverage")
	requireStatus(t, rec, want)
	var body struct{ Data netpolAnswer }
	if want == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
	}
	return body.Data
}

// A policy isolates a pod for ingress only when its policyTypes include
// Ingress, and for egress when they include Egress; policies don't apply
// to pods on the host's network.
func TestNetpolCoverage_IngressAndEgressApart(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(
		netpolPod("shop", "web", false), netpolPod("shop", "agent", true),
		netpol("shop", "egress-only", networkingv1.PolicyTypeEgress),
		netpolPod("pay", "api", false),
		netpol("pay", "both", networkingv1.PolicyTypeIngress, networkingv1.PolicyTypeEgress),
	)
	got := getCoverage(t, cs, http.StatusOK)
	if got.TotalPods != 2 || got.HostNetworkPods != 1 {
		t.Errorf("total %d, hostNetwork %d; want 2 and 1", got.TotalPods, got.HostNetworkPods)
	}
	if got.CoveredPods != 1 || got.EgressCoveredPods != 2 {
		t.Errorf("ingress covered %d, egress covered %d; want 1 (pay/api) and 2", got.CoveredPods, got.EgressCoveredPods)
	}
	if len(got.UncoveredWorkloads) != 1 || got.UncoveredWorkloads[0].Name != "web" {
		t.Errorf("uncovered = %+v, want shop/web, open to ingress", got.UncoveredWorkloads)
	}
}

// Every page of both lists is read.
func TestNetpolCoverage_ReadsEveryPage(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset()
	calls := 0
	cs.PrependReactor("list", "pods", func(a ktesting.Action) (bool, runtime.Object, error) {
		calls++
		page := 0
		if c := a.(ktesting.ListActionImpl).GetListOptions().Continue; c != "" {
			_, _ = fmt.Sscanf(c, "page-%d", &page)
		}
		list := &corev1.PodList{}
		for i := range 3 {
			list.Items = append(list.Items, *netpolPod("shop", fmt.Sprintf("p%d-%d", page, i), false))
		}
		if page < 2 {
			list.Continue = fmt.Sprintf("page-%d", page+1)
		}
		return true, list, nil
	})
	if got := getCoverage(t, cs, http.StatusOK); got.TotalPods != 9 || calls != 3 {
		t.Errorf("total %d after %d lists, want 9 after 3", got.TotalPods, calls)
	}
}

// A refusal stays a refusal.
func TestNetpolCoverage_Forbidden(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset()
	cs.PrependReactor("list", "networkpolicies", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: "networking.k8s.io", Resource: "networkpolicies"}, "", nil)
	})
	getCoverage(t, cs, http.StatusForbidden)
}
