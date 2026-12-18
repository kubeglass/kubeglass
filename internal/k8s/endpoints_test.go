// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"testing"

	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/utils/ptr"
)

func slice(ns, name, service string, family discoveryv1.AddressType, eps ...discoveryv1.Endpoint) *discoveryv1.EndpointSlice {
	return &discoveryv1.EndpointSlice{
		ObjectMeta:  metav1.ObjectMeta{Namespace: ns, Name: name, Labels: map[string]string{discoveryv1.LabelServiceName: service}},
		AddressType: family,
		Endpoints:   eps,
	}
}

func pod(name, ip string, ready *bool) discoveryv1.Endpoint {
	return discoveryv1.Endpoint{
		Addresses:  []string{ip},
		Conditions: discoveryv1.EndpointConditions{Ready: ready},
		TargetRef:  &corev1.ObjectReference{Kind: "Pod", Namespace: "prod", Name: name, UID: types.UID("uid-" + name)},
	}
}

func TestCountEndpointsByService(t *testing.T) {
	t.Parallel()
	slices := []discoveryv1.EndpointSlice{
		// Dual-stack: the same two pods appear in an IPv4 and an IPv6 slice.
		*slice("prod", "web-v4", "web", discoveryv1.AddressTypeIPv4, pod("a", "10.0.0.1", ptr.To(true)), pod("b", "10.0.0.2", ptr.To(false))),
		*slice("prod", "web-v6", "web", discoveryv1.AddressTypeIPv6, pod("a", "fd00::1", ptr.To(true)), pod("b", "fd00::2", ptr.To(false))),
		// No ready condition means ready.
		*slice("prod", "api-1", "api", discoveryv1.AddressTypeIPv4, pod("c", "10.0.0.3", nil)),
		// Slices without a service label are ignored.
		*slice("prod", "orphan", "", discoveryv1.AddressTypeIPv4, pod("d", "10.0.0.4", ptr.To(true))),
	}

	got := CountEndpointsByService(slices)
	if c := got[types.NamespacedName{Namespace: "prod", Name: "web"}]; c != (EndpointCounts{Ready: 1, NotReady: 1}) {
		t.Errorf("web = %+v, want 1 ready and 1 not ready", c)
	}
	if c := got[types.NamespacedName{Namespace: "prod", Name: "api"}]; c != (EndpointCounts{Ready: 1}) {
		t.Errorf("api = %+v, want 1 ready", c)
	}
	if len(got) != 2 {
		t.Errorf("services = %d, want 2", len(got))
	}
}

func TestServiceEndpointCounts(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(
		slice("prod", "web-1", "web", discoveryv1.AddressTypeIPv4, pod("a", "10.0.0.1", ptr.To(true))),
		slice("prod", "other-1", "other", discoveryv1.AddressTypeIPv4, pod("b", "10.0.0.2", ptr.To(true))),
	)
	c, err := ServiceEndpointCounts(context.Background(), cs, "prod", "web")
	if err != nil || c != (EndpointCounts{Ready: 1}) {
		t.Errorf("counts = %+v, %v; want 1 ready", c, err)
	}
}
