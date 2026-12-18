// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"testing"

	"k8s.io/apimachinery/pkg/runtime"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
)

func testManager() *KubeManager {
	return NewTestKubeManager(fake.NewSimpleClientset(), fakedynamic.NewSimpleDynamicClient(runtime.NewScheme()))
}

func TestClientsFor_LocalUserGetsSharedClients(t *testing.T) {
	km := testManager()
	for _, user := range []string{"", "local-user"} {
		c, err := km.ClientsFor("", user, nil)
		if err != nil {
			t.Fatal(err)
		}
		if c.Clientset != km.Clientset() || c.Config.Impersonate.UserName != "" {
			t.Errorf("user %q: want the shared, non-impersonated clients", user)
		}
	}
}

func TestClientsFor_ImpersonatesAndCaches(t *testing.T) {
	km := testManager()
	a, err := km.ClientsFor("", "alice", []string{"devs", "ops"})
	if err != nil {
		t.Fatal(err)
	}
	if a.Config.Impersonate.UserName != "alice" || len(a.Config.Impersonate.Groups) != 2 {
		t.Fatalf("impersonation = %+v", a.Config.Impersonate)
	}
	if km.RESTConfig().Impersonate.UserName != "" {
		t.Fatal("the shared REST config was modified")
	}
	again, _ := km.ClientsFor("", "alice", []string{"ops", "devs"})
	if again != a {
		t.Error("same identity (groups in another order) should reuse the cached clients")
	}
	bob, _ := km.ClientsFor("", "bob", nil)
	if bob == a {
		t.Error("different users must not share clients")
	}
}

func TestClientsFor_UnknownContext(t *testing.T) {
	if _, err := testManager().ClientsFor("no-such-context", "alice", nil); err == nil {
		t.Fatal("expected an error for a context that is not in the kubeconfig")
	}
}

func TestRequest_FallsBackToSharedClients(t *testing.T) {
	km := testManager()
	if c := km.Request(context.Background()); c.Clientset != km.Clientset() {
		t.Error("without request clients, Request should return the shared ones")
	}
	want := &Clients{User: "alice"}
	if got := km.Request(WithClients(context.Background(), want)); got != want {
		t.Error("Request should return the clients stored in the context")
	}
}
