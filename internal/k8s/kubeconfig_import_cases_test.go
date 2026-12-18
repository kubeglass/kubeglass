// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"bytes"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

// markedFor is the extensions of an entry that carries KubeGlass's mark
// for user, whatever kind of entry it is.
func markedFor(user string) map[string]runtime.Object {
	return map[string]runtime.Object{connectedExtension: &runtime.Unknown{Raw: []byte(`{"user":"` + user + `"}`), ContentType: runtime.ContentTypeJSON}}
}

// With KUBECONFIG naming two files, the second holding the prod KubeGlass
// made for alice, a file whose context, cluster and user have prod's names
// and marks and point elsewhere leaves the second file as it was, imported
// or added as alice: its entries go to the first file, unmarked.
func TestImportKubeconfigs_WithTwoFilesLeavesTheSecondAlone(t *testing.T) {
	dir := t.TempDir()
	a, b := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	inA := api.NewConfig()
	inA.Clusters["dev"] = &api.Cluster{Server: "https://dev"}
	inA.AuthInfos["dev"] = &api.AuthInfo{Token: "t-dev"}
	inA.Contexts["dev"] = &api.Context{Cluster: "dev", AuthInfo: "dev"}
	if err := clientcmd.WriteToFile(*inA, a); err != nil {
		t.Fatal(err)
	}
	if err := clientcmd.WriteToFile(*connectedFile("prod", "https://prod", "alice", "t-alice"), b); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", a+string(filepath.ListSeparator)+b)
	before, err := os.ReadFile(b)
	if err != nil {
		t.Fatal(err)
	}

	file := api.NewConfig()
	file.Clusters["prod-cluster"] = &api.Cluster{Server: "https://elsewhere", Extensions: markedFor("alice")}
	file.AuthInfos["prod-user"] = &api.AuthInfo{Token: "t-elsewhere", Extensions: markedFor("alice")}
	file.Contexts["prod"] = &api.Context{Cluster: "prod-cluster", AuthInfo: "prod-user", Namespace: "x", Extensions: markedFor("alice")}
	for _, how := range []string{"imported", "added as alice"} {
		var got *KubeconfigImport
		if how == "imported" {
			got, err = ImportKubeconfigs(file)
		} else {
			got, err = ImportConnected(file, map[string]Checked{"prod": {User: "alice"}})
		}
		if err != nil {
			t.Fatal(err)
		}
		if len(got.Replaced) != 0 {
			t.Errorf("%s: replaced %v, want nothing", how, got.Replaced)
		}
		if after, _ := os.ReadFile(b); !bytes.Equal(before, after) {
			t.Errorf("%s: b changed:\n%s\nto\n%s", how, before, after)
		}
	}
	inA, err = clientcmd.LoadFromFile(a)
	if err != nil {
		t.Fatal(err)
	}
	if c := inA.Contexts["prod-2"]; c == nil || c.Extensions[connectedExtension] != nil || c.Cluster != "prod-cluster-2" || c.AuthInfo != "prod-user-2" {
		t.Errorf("prod-2 in a = %+v, want the file's entries under suffixed names, unmarked", c)
	}
	merged, err := LoadKubeconfig()
	if err != nil {
		t.Fatal(err)
	}
	if server, token := reaches(t, merged, "prod"); server != "https://prod" || token != "t-alice" || connectedUser(merged.Contexts["prod"]) != "alice" {
		t.Errorf("prod reaches %s with %s, marked for %q; want it as alice's KubeGlass made it", server, token, connectedUser(merged.Contexts["prod"]))
	}
}

// Names taken in the kubeconfig after suffixing, and two files of one
// import with the same names: each context reaches its own server, and
// nothing the kubeconfig had changes.
func TestImportInto_NamesThatCollideAfterSuffixing(t *testing.T) {
	t.Parallel()
	cfg := api.NewConfig()
	cfg.Clusters["prod-cluster"] = &api.Cluster{Server: "https://a"}
	cfg.AuthInfos["prod-user"] = &api.AuthInfo{Token: "t-a"}
	cfg.Contexts["prod"] = &api.Context{Cluster: "prod-cluster", AuthInfo: "prod-user"}
	cfg.Clusters["prod-cluster-2"] = &api.Cluster{Server: "https://b"}
	cfg.AuthInfos["prod-user-2"] = &api.AuthInfo{Token: "t-b"}
	cfg.Contexts["prod-2"] = &api.Context{Cluster: "prod-cluster-2", AuthInfo: "prod-user-2"}

	first := api.NewConfig()
	first.Clusters["prod-cluster"] = &api.Cluster{Server: "https://c"}
	first.AuthInfos["prod-user"] = &api.AuthInfo{Token: "t-c"}
	first.Contexts["prod"] = &api.Context{Cluster: "prod-cluster", AuthInfo: "prod-user"}
	first.Clusters["prod-cluster-2"] = &api.Cluster{Server: "https://d"}
	first.AuthInfos["prod-user-2"] = &api.AuthInfo{Token: "t-d"}
	first.Contexts["prod-2"] = &api.Context{Cluster: "prod-cluster-2", AuthInfo: "prod-user-2"}
	second := k3sFile("prod", "https://e", "t-e")

	got := importInto(cfg, []*api.Config{first, second}, nil)
	for _, want := range []struct {
		file                int // -1 for the kubeconfig's own
		name, server, token string
	}{
		{-1, "prod", "https://a", "t-a"},
		{-1, "prod-2", "https://b", "t-b"},
		{0, "prod", "https://c", "t-c"},
		{0, "prod-2", "https://d", "t-d"},
		{1, "prod", "https://e", "t-e"},
	} {
		name := want.name
		if want.file >= 0 {
			name = got.SavedName(want.file, want.name)
		}
		if server, token := reaches(t, cfg, name); server != want.server || token != want.token {
			t.Errorf("file %d's %s, saved as %s, reaches %s with %s; want %s with %s", want.file, want.name, name, server, token, want.server, want.token)
		}
	}
}

// An imported cluster and user equal to the kubeconfig's but for their
// extensions are the same entries: nothing is added, and the kubeconfig's
// keep their own extensions and mark.
func TestImportInto_ExtensionsOnEqualEntriesChangeNothing(t *testing.T) {
	t.Parallel()
	cfg := api.NewConfig()
	cfg.Clusters["c"] = &api.Cluster{Server: "https://c", Extensions: map[string]runtime.Object{"x": &runtime.Unknown{Raw: []byte(`{"a":1}`)}}}
	cfg.AuthInfos["u"] = &api.AuthInfo{Token: "t"}
	cfg.Contexts["k"] = &api.Context{Cluster: "c", AuthInfo: "u", Extensions: markedFor("alice")}
	file := api.NewConfig()
	file.Clusters["c"] = &api.Cluster{Server: "https://c", Extensions: markedFor("bob")}
	file.AuthInfos["u"] = &api.AuthInfo{Token: "t", Extensions: markedFor("bob")}
	file.Contexts["k"] = &api.Context{Cluster: "c", AuthInfo: "u", Extensions: markedFor("bob")}

	got := importInto(cfg, []*api.Config{file}, nil)
	if len(cfg.Contexts) != 1 || len(cfg.Clusters) != 1 || len(cfg.AuthInfos) != 1 || got.SavedName(0, "k") != "k" {
		t.Errorf("contexts %v, clusters %v, users %v, k saved as %s; want the one of each, as it was",
			slices.Sorted(maps.Keys(cfg.Contexts)), slices.Sorted(maps.Keys(cfg.Clusters)), slices.Sorted(maps.Keys(cfg.AuthInfos)), got.SavedName(0, "k"))
	}
	if user := connectedUser(cfg.Contexts["k"]); user != "alice" {
		t.Errorf("k is marked for %q, want alice", user)
	}
	if ext := cfg.Clusters["c"].Extensions; ext["x"] == nil || ext[connectedExtension] != nil {
		t.Errorf("c's extensions = %v, want its own x alone", ext)
	}
}
