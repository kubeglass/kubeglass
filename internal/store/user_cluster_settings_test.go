// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"fmt"
	"slices"
	"testing"
)

func TestUserClusterSettings_PerUser(t *testing.T) {
	s := openTestStore(t)
	yes := true
	alice := UserClusterSettings{DisplayName: "Shop EU", DefaultNamespace: "shop", Production: &yes, Color: "blue", AllowedNamespaces: []string{"shop"}}
	if err := s.SetUserClusterSettings("alice", "eks-eu", alice); err != nil {
		t.Fatal(err)
	}
	if err := s.SetUserClusterSettings("bob", "eks-eu", UserClusterSettings{ReadOnly: true}); err != nil {
		t.Fatal(err)
	}

	got, err := s.UserClusterSettings("alice")
	if err != nil {
		t.Fatal(err)
	}
	a := got["eks-eu"]
	if a.DisplayName != "Shop EU" || a.Production == nil || !*a.Production || a.ReadOnly || a.Color != "blue" || a.DefaultNamespace != "shop" {
		t.Errorf("alice's settings = %+v", a)
	}
	bob, _ := s.UserClusterSettings("bob")
	if !bob["eks-eu"].ReadOnly || bob["eks-eu"].DisplayName != "" {
		t.Errorf("bob's settings = %+v", bob["eks-eu"])
	}
	nobody, err := s.UserClusterSettings("carol")
	if err != nil || len(nobody) != 0 {
		t.Errorf("a user who saved nothing gets %v, %v", nobody, err)
	}
}

func TestUserClusterSettings_ZeroRemoves(t *testing.T) {
	s := openTestStore(t)
	if err := s.SetUserClusterSettings("alice", "dev", UserClusterSettings{Color: "green"}); err != nil {
		t.Fatal(err)
	}
	if err := s.SetUserClusterSettings("alice", "dev", UserClusterSettings{}); err != nil {
		t.Fatal(err)
	}
	got, _ := s.UserClusterSettings("alice")
	if len(got) != 0 {
		t.Errorf("settings that say nothing should remove the entry, got %v", got)
	}
}

func TestUserClusterSettings_Bounded(t *testing.T) {
	s := openTestStore(t)
	for i := range MaxUserClusters {
		if err := s.SetUserClusterSettings("alice", fmt.Sprintf("c%d", i), UserClusterSettings{Color: "red"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.SetUserClusterSettings("alice", "one-more", UserClusterSettings{Color: "red"}); err == nil {
		t.Error("expected an error past the limit")
	}
	// Changing a cluster already kept still works.
	if err := s.SetUserClusterSettings("alice", "c0", UserClusterSettings{Color: "blue"}); err != nil {
		t.Errorf("updating a kept cluster: %v", err)
	}
}

// The change recorder records first the namespaces anyone limited a
// cluster to or opens it in.
func TestUserClusterSettings_SettingsNamespaces(t *testing.T) {
	s := openTestStore(t)
	if got, err := s.SettingsNamespaces("eks-eu"); err != nil || len(got) != 0 {
		t.Fatalf("before anyone saved: %v, %v", got, err)
	}
	for user, v := range map[string]UserClusterSettings{
		"alice": {AllowedNamespaces: []string{"shop", "pay"}},
		"bob":   {AllowedNamespaces: []string{"shop", "web"}},
		"carol": {Color: "red", DefaultNamespace: "ops"},
	} {
		if err := s.SetUserClusterSettings(user, "eks-eu", v); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.SetUserClusterSettings("dave", "kind", UserClusterSettings{AllowedNamespaces: []string{"dev"}}); err != nil {
		t.Fatal(err)
	}
	got, err := s.SettingsNamespaces("eks-eu")
	if err != nil || !slices.Equal(got, []string{"ops", "pay", "shop", "web"}) {
		t.Fatalf("got %v, %v", got, err)
	}
}
