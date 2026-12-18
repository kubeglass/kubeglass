// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"

	discoveryv1 "k8s.io/api/discovery/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
)

// EndpointCounts is how many of a Service's endpoints are ready.
type EndpointCounts struct {
	Ready    int
	NotReady int
}

// Total returns the number of endpoints.
func (c EndpointCounts) Total() int { return c.Ready + c.NotReady }

// ServiceEndpointCounts counts the endpoints of one Service from its
// EndpointSlices (the replacement for the deprecated Endpoints API).
func ServiceEndpointCounts(ctx context.Context, cs kubernetes.Interface, namespace, service string) (EndpointCounts, error) {
	list, err := cs.DiscoveryV1().EndpointSlices(namespace).List(ctx, metav1.ListOptions{
		LabelSelector: discoveryv1.LabelServiceName + "=" + service,
	})
	if err != nil {
		return EndpointCounts{}, err
	}
	return CountEndpointsByService(list.Items)[types.NamespacedName{Namespace: namespace, Name: service}], nil
}

// CountEndpointsByService groups EndpointSlices by the Service they belong
// to and counts ready and not-ready endpoints. An endpoint that appears in
// several slices, as in dual-stack Services with an IPv4 and an IPv6 slice,
// is counted once.
func CountEndpointsByService(slices []discoveryv1.EndpointSlice) map[types.NamespacedName]EndpointCounts {
	type key struct {
		service  types.NamespacedName
		endpoint string
	}
	seen := make(map[key]bool)
	counts := make(map[types.NamespacedName]EndpointCounts)
	for i := range slices {
		s := &slices[i]
		name := s.Labels[discoveryv1.LabelServiceName]
		if name == "" {
			continue
		}
		svc := types.NamespacedName{Namespace: s.Namespace, Name: name}
		for _, ep := range s.Endpoints {
			id := endpointID(ep)
			if id == "" || seen[key{svc, id}] {
				continue
			}
			seen[key{svc, id}] = true
			c := counts[svc]
			// A missing ready condition means ready (see EndpointConditions).
			if ep.Conditions.Ready == nil || *ep.Conditions.Ready {
				c.Ready++
			} else {
				c.NotReady++
			}
			counts[svc] = c
		}
	}
	return counts
}

// endpointID identifies an endpoint across address families: by the pod it
// points to when known, otherwise by its first address.
func endpointID(ep discoveryv1.Endpoint) string {
	if ep.TargetRef != nil && ep.TargetRef.UID != "" {
		return string(ep.TargetRef.UID)
	}
	if ep.TargetRef != nil && ep.TargetRef.Name != "" {
		return ep.TargetRef.Kind + "/" + ep.TargetRef.Namespace + "/" + ep.TargetRef.Name
	}
	if len(ep.Addresses) > 0 {
		return ep.Addresses[0]
	}
	return ""
}
