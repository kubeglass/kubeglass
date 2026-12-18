// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
)

// metrics-server's API answers a user who may not list pod metrics across
// the cluster with a Status, as the API server does.
const forbiddenStatus = `{"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":"pods.metrics.k8s.io is forbidden: User \"system:serviceaccount:shop:viewer\" cannot list resource \"pods\" in API group \"metrics.k8s.io\" at the cluster scope","reason":"Forbidden","details":{"group":"metrics.k8s.io","kind":"pods"},"code":403}`

// The refusal came out as "fetch pod metrics: unknown", which said neither
// that it was a refusal nor why.
func TestK8sMetrics_KeepsTheAPIServersRefusal(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(forbiddenStatus))
	}))
	t.Cleanup(srv.Close)
	c, err := NewK8sMetricsClient(fake.NewClientset(), &rest.Config{Host: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	_, podsErr := c.GetPodResourceUsage(context.Background(), "")
	_, nodesErr := c.NodeSamples(context.Background())
	for name, err := range map[string]error{"pods": podsErr, "nodes": nodesErr} {
		if !apierrors.IsForbidden(err) || !strings.Contains(err.Error(), "cannot list resource") {
			t.Errorf("%s: %v, want the API server's refusal", name, err)
		}
	}
}
