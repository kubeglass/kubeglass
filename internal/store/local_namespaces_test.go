// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"fmt"
	"slices"
	"testing"

	bolt "go.etcd.io/bbolt"
)

// The namespaces are kept in their order, per cluster, across a restart,
// and setting the same ones again changes nothing.
func TestLocalNamespaces_KeptAcrossARestart(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if changed, err := s.SetLocalNamespaces("colima", []string{"shop", "pay"}); err != nil || !changed {
		t.Fatalf("set: %v, %v", changed, err)
	}
	if changed, err := s.SetLocalNamespaces("colima", []string{"shop", "pay"}); err != nil || changed {
		t.Fatalf("the same again: %v, %v", changed, err)
	}
	if changed, _ := s.SetLocalNamespaces("colima", []string{"pay", "shop"}); !changed {
		t.Fatal("another order is a change: the first come first")
	}
	if _, err := s.SetLocalNamespaces("kind", []string{"dev"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	s, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	got, err := s.ClusterLocalNamespaces("colima")
	if err != nil || !slices.Equal(got, []string{"pay", "shop"}) {
		t.Fatalf("after a restart: %v, %v", got, err)
	}
	all, err := s.LocalNamespaces()
	if err != nil || len(all) != 2 || !slices.Equal(all["kind"], []string{"dev"}) {
		t.Fatalf("all: %v, %v", all, err)
	}
	if none, err := s.ClusterLocalNamespaces("other"); err != nil || none != nil {
		t.Fatalf("a cluster with none: %v, %v", none, err)
	}
}

func TestLocalNamespaces_NoneRemoves(t *testing.T) {
	s := openTestStore(t)
	if changed, _ := s.SetLocalNamespaces("colima", nil); changed {
		t.Error("removing what isn't there is no change")
	}
	if _, err := s.SetLocalNamespaces("colima", []string{"shop"}); err != nil {
		t.Fatal(err)
	}
	if changed, err := s.SetLocalNamespaces("colima", []string{}); err != nil || !changed {
		t.Fatalf("remove: %v, %v", changed, err)
	}
	if all, _ := s.LocalNamespaces(); len(all) != 0 {
		t.Errorf("left %v", all)
	}
}

func TestLocalNamespaces_Bounded(t *testing.T) {
	s := openTestStore(t)
	if _, err := s.SetLocalNamespaces("colima", make([]string, MaxLocalNamespaces+1)); err == nil {
		t.Error("too many namespaces for one cluster were kept")
	}
	for i := range MaxUserClusters {
		if _, err := s.SetLocalNamespaces(fmt.Sprintf("c%d", i), []string{"a"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.SetLocalNamespaces("one-more", []string{"a"}); err == nil {
		t.Error("a cluster past the bound was kept")
	}
	if _, err := s.SetLocalNamespaces("c0", []string{"b"}); err != nil {
		t.Errorf("one already kept can change: %v", err)
	}
	if _, err := s.SetLocalNamespaces("c1", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetLocalNamespaces("one-more", []string{"a"}); err != nil {
		t.Errorf("with room again: %v", err)
	}
}

// A value that can't be read is left out, said, and replaced by the next save.
func TestLocalNamespaces_Unreadable(t *testing.T) {
	s := openTestStore(t)
	if _, err := s.SetLocalNamespaces("good", []string{"a"}); err != nil {
		t.Fatal(err)
	}
	if err := s.db.Update(func(tx *bolt.Tx) error { return tx.Bucket(bucketLocalNamespaces).Put([]byte("bad"), []byte("{")) }); err != nil {
		t.Fatal(err)
	}
	all, err := s.LocalNamespaces()
	if err == nil || len(all) != 1 || !slices.Equal(all["good"], []string{"a"}) {
		t.Fatalf("all: %v, %v", all, err)
	}
	if changed, err := s.SetLocalNamespaces("bad", []string{"b"}); err != nil || !changed {
		t.Fatalf("replace: %v, %v", changed, err)
	}
	if all, err := s.LocalNamespaces(); err != nil || len(all) != 2 {
		t.Errorf("after: %v, %v", all, err)
	}
}
