// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"testing"

	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// The metrics-server client for a request reads as the request's identity
// on its cluster. Clients are short-lived, so a later one, for another
// identity or cluster, can sit at the address an earlier one had; that
// must not get the earlier one's metrics client.
func TestUserMetricsServer_KeyedByClusterAndIdentity(t *testing.T) {
	t.Parallel()
	cfg := &rest.Config{Host: "https://metrics-key-test"}
	c := &k8s.Clients{Context: "metrics-key-test", User: "alice", Groups: []string{"devs"}, Clientset: fake.NewClientset(), Config: cfg}
	alice := userMetricsServer(c)
	if alice == nil {
		t.Fatal("no metrics client")
	}
	if again := userMetricsServer(&k8s.Clients{Context: c.Context, User: "alice", Groups: []string{"devs"}, Clientset: c.Clientset, Config: cfg}); again != alice {
		t.Error("the same identity on the same cluster got a new metrics client")
	}

	// The same address, now another identity's clients.
	c.User, c.Groups, c.Clientset, c.Config = "bob", nil, fake.NewClientset(), &rest.Config{Host: "https://metrics-key-test"}
	if userMetricsServer(c) == alice {
		t.Error("bob's request got alice's metrics client")
	}
	// And another cluster's.
	c.Context, c.User = "metrics-key-other", "alice"
	if userMetricsServer(c) == alice {
		t.Error("another cluster's request got this cluster's metrics client")
	}
}
