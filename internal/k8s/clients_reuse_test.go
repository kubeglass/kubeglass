// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"testing"

	"k8s.io/client-go/rest"
)

// Go gives a freed REST config's address to the next one. Impersonated
// and token clients were cached by that address, so a manager whose config
// sat where an old one's had been got the old one's clients, which go to
// the old cluster. Here the new manager has the old config itself with new
// contents, as a reused address would look.
func TestClientsFor_NewConfigAtAnOldAddress(t *testing.T) {
	cfg := &rest.Config{Host: "https://old.example"}
	old := testManager()
	SetTestRESTConfig(old, cfg)
	if _, err := old.ClientsFor("", "alice", nil); err != nil {
		t.Fatal(err)
	}
	tok := userToken{token: "reuse-token", cluster: "test-context"}
	if _, err := old.clientsWithToken("", tok, "alice", nil, "", nil); err != nil {
		t.Fatal(err)
	}

	cfg.Host = "https://new.example"
	km := testManager()
	SetTestRESTConfig(km, cfg)
	c, err := km.ClientsFor("", "alice", nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.Config.Host != cfg.Host {
		t.Errorf("impersonated clients go to %s, want %s: they are the old manager's", c.Config.Host, cfg.Host)
	}
	tc, err := km.clientsWithToken("", tok, "alice", nil, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if tc.Config.Host != cfg.Host {
		t.Errorf("token clients go to %s, want %s: they are the old manager's", tc.Config.Host, cfg.Host)
	}
	if c.ID() == 0 || c.ID() == tc.ID() {
		t.Errorf("clients IDs %d and %d, want two different ones", c.ID(), tc.ID())
	}
}
