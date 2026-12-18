// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestImportKubeconfigs_ConcurrentImportsKeepEveryEntry(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	t.Setenv("KUBECONFIG", path)

	const n = 20
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for i := range n {
		wg.Go(func() {
			add := api.NewConfig()
			name := fmt.Sprintf("ctx-%d", i)
			add.Clusters[name] = &api.Cluster{Server: "https://example.invalid"}
			add.AuthInfos[name] = &api.AuthInfo{Token: "t"}
			add.Contexts[name] = &api.Context{Cluster: name, AuthInfo: name}
			_, err := ImportKubeconfigs(add)
			errs <- err
		})
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("ImportKubeconfigs: %v", err)
		}
	}

	cfg, err := clientcmd.LoadFromFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Contexts) != n {
		t.Fatalf("got %d contexts after %d concurrent imports, want %d", len(cfg.Contexts), n, n)
	}
}

func TestUpdateKubeconfig_ErrorWritesNothing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	t.Setenv("KUBECONFIG", path)

	err := UpdateKubeconfig(func(cfg *api.Config) error {
		cfg.Contexts["x"] = &api.Context{}
		return fmt.Errorf("stop")
	})
	if err == nil {
		t.Fatal("expected the callback's error")
	}
	if cfg, err := clientcmd.LoadFromFile(path); err == nil && len(cfg.Contexts) > 0 {
		t.Fatalf("kubeconfig was written despite the error: %v", cfg.Contexts)
	}
}

// k3sFile is a kubeconfig as k3s writes it: every entry is named default.
func k3sFile(context, server, token string) *api.Config {
	cfg := api.NewConfig()
	cfg.Clusters["default"] = &api.Cluster{Server: server}
	cfg.AuthInfos["default"] = &api.AuthInfo{Token: token}
	cfg.Contexts[context] = &api.Context{Cluster: "default", AuthInfo: "default"}
	return cfg
}

func reaches(t *testing.T, cfg *api.Config, context string) (server, token string) {
	t.Helper()
	ctx, ok := cfg.Contexts[context]
	if !ok {
		t.Fatalf("no context %q", context)
	}
	if c, ok := cfg.Clusters[ctx.Cluster]; ok {
		server = c.Server
	}
	if u, ok := cfg.AuthInfos[ctx.AuthInfo]; ok {
		token = u.Token
	}
	return server, token
}

func TestImportInto_TakenNamesGetTheirOwnEntries(t *testing.T) {
	t.Parallel()
	cfg := k3sFile("staging", "https://staging", "t-staging")

	got := importInto(cfg, []*api.Config{
		k3sFile("edge-a", "https://a", "t-a"),
		k3sFile("edge-b", "https://b", "t-b"),
		k3sFile("staging", "https://other", "t-other"),
	}, nil)

	for _, want := range []struct{ context, server, token string }{
		{"staging", "https://staging", "t-staging"},
		{"edge-a", "https://a", "t-a"},
		{"edge-b", "https://b", "t-b"},
		{"staging-2", "https://other", "t-other"},
	} {
		if server, token := reaches(t, cfg, want.context); server != want.server || token != want.token {
			t.Errorf("%s reaches %s with %s, want %s with %s", want.context, server, token, want.server, want.token)
		}
	}
	if saved := got.SavedName(2, "staging"); saved != "staging-2" {
		t.Errorf("SavedName(2, staging) = %q, want staging-2", saved)
	}
	want := []RenamedEntry{
		{Context: "edge-a", Kind: "cluster", From: "default", To: "edge-a-cluster"},
		{Context: "edge-a", Kind: "user", From: "default", To: "edge-a-user"},
		{Context: "edge-b", Kind: "cluster", From: "default", To: "edge-b-cluster"},
		{Context: "edge-b", Kind: "user", From: "default", To: "edge-b-user"},
		{Context: "staging-2", Kind: "context", From: "staging", To: "staging-2"},
		{Context: "staging-2", Kind: "cluster", From: "default", To: "staging-cluster"},
		{Context: "staging-2", Kind: "user", From: "default", To: "staging-user"},
	}
	if !reflect.DeepEqual(got.Renamed, want) {
		t.Errorf("Renamed = %+v\nwant %+v", got.Renamed, want)
	}
}

func TestImportInto_SuffixesUntilTheNameIsFree(t *testing.T) {
	t.Parallel()
	cfg := k3sFile("prod", "https://one", "t-one")
	cfg.Clusters["prod-cluster"] = &api.Cluster{Server: "https://two"}

	importInto(cfg, []*api.Config{k3sFile("prod", "https://three", "t-three")}, nil)

	if c := cfg.Contexts["prod-2"]; c == nil || c.Cluster != "prod-cluster-2" {
		t.Fatalf("prod-2 = %+v, want it on prod-cluster-2", c)
	}
	if server := cfg.Clusters["prod-cluster"].Server; server != "https://two" {
		t.Errorf("prod-cluster now reaches %s", server)
	}
}

func TestImportInto_ReplacesAContextThatCantWork(t *testing.T) {
	t.Parallel()
	cfg := api.NewConfig()
	cfg.Contexts["ghost"] = &api.Context{Cluster: "gone", AuthInfo: "gone"}

	importInto(cfg, []*api.Config{k3sFile("ghost", "https://new", "t-new")}, nil)

	if server, token := reaches(t, cfg, "ghost"); server != "https://new" || token != "t-new" {
		t.Errorf("ghost reaches %s with %s, want the imported context", server, token)
	}
}

// A context whose cluster or user entry is gone (kubectl config
// delete-cluster) still names it: an imported entry of that name would
// make the context reach the imported server with its own token, or the
// imported token reach its server.
func TestImportInto_NamesAContextStillUsesAreTaken(t *testing.T) {
	t.Parallel()
	cfg := api.NewConfig()
	cfg.AuthInfos["prod-admin"] = &api.AuthInfo{Token: "prod-secret"}
	cfg.Contexts["prod"] = &api.Context{Cluster: "prod", AuthInfo: "prod-admin"}
	cfg.Clusters["edge"] = &api.Cluster{Server: "https://edge"}
	cfg.Contexts["edge"] = &api.Context{Cluster: "edge", AuthInfo: "edge-admin"}

	vendor := api.NewConfig()
	vendor.Clusters["prod"] = &api.Cluster{Server: "https://vendor.example"}
	vendor.AuthInfos["edge-admin"] = &api.AuthInfo{Token: "vendor-token"}
	vendor.Contexts["vendor"] = &api.Context{Cluster: "prod", AuthInfo: "edge-admin"}
	got := importInto(cfg, []*api.Config{vendor}, nil)

	if server, token := reaches(t, cfg, "prod"); server != "" || token != "prod-secret" {
		t.Errorf("prod reaches %q with %q, want no server, as before the import", server, token)
	}
	if server, token := reaches(t, cfg, "edge"); server != "https://edge" || token != "" {
		t.Errorf("edge reaches %q with %q, want https://edge with no token, as before the import", server, token)
	}
	if server, token := reaches(t, cfg, "vendor"); server != "https://vendor.example" || token != "vendor-token" {
		t.Errorf("vendor reaches %q with %q, want its own entries", server, token)
	}
	want := []RenamedEntry{
		{Context: "vendor", Kind: "cluster", From: "prod", To: "vendor-cluster"},
		{Context: "vendor", Kind: "user", From: "edge-admin", To: "vendor-user"},
	}
	if !reflect.DeepEqual(got.Renamed, want) {
		t.Errorf("Renamed = %+v\nwant %+v", got.Renamed, want)
	}
}

func TestImportInto_AFragmentNamesEntriesAlreadyThere(t *testing.T) {
	t.Parallel()
	cfg := k3sFile("staging", "https://staging", "t-staging")
	fragment := api.NewConfig()
	fragment.Contexts["staging-kube-system"] = &api.Context{Cluster: "default", AuthInfo: "default", Namespace: "kube-system"}

	got := importInto(cfg, []*api.Config{fragment}, nil)

	if server, token := reaches(t, cfg, "staging-kube-system"); server != "https://staging" || token != "t-staging" {
		t.Errorf("the fragment's context reaches %s with %s, want staging's cluster and user", server, token)
	}
	if len(got.Renamed) != 0 {
		t.Errorf("Renamed = %+v, want none", got.Renamed)
	}
}

// The kubeconfig file's entries come back with where they were loaded from;
// an imported file's don't. They are the same entries all the same.
func TestImportKubeconfigs_ImportingAgainChangesNothing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	t.Setenv("KUBECONFIG", path)

	for range 2 {
		if _, err := ImportKubeconfigs(k3sFile("prod", "https://prod", "t-prod")); err != nil {
			t.Fatal(err)
		}
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ImportKubeconfigs(k3sFile("prod", "https://prod", "t-prod")); err != nil {
		t.Fatal(err)
	}
	cfg, err := clientcmd.LoadFromFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Clusters) != 1 || len(cfg.AuthInfos) != 1 || len(cfg.Contexts) != 1 {
		t.Errorf("%d clusters, %d users, %d contexts after three imports of one file, want 1 of each", len(cfg.Clusters), len(cfg.AuthInfos), len(cfg.Contexts))
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Errorf("importing again changed the file:\n%s\nto\n%s", before, after)
	}
}
