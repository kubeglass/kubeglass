// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"path/filepath"
	"reflect"
	"testing"

	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

// plainFile is a context for server with token, as adding a cluster by
// token or SSO makes it.
func plainFile(context, server, token string) *api.Config {
	cfg := api.NewConfig()
	cfg.Clusters[context+"-cluster"] = &api.Cluster{Server: server}
	cfg.AuthInfos[context+"-user"] = &api.AuthInfo{Token: token}
	cfg.Contexts[context] = &api.Context{Cluster: context + "-cluster", AuthInfo: context + "-user", Namespace: "default"}
	return cfg
}

// connectedFile is plainFile marked as KubeGlass's for user, as the
// kubeconfig holds a context KubeGlass made.
func connectedFile(context, server, user, token string) *api.Config {
	cfg := plainFile(context, server, token)
	markConnected(cfg.Contexts[context], user)
	return cfg
}

// Adding a cluster again, by token or SSO, for the same user at the same
// server replaces the credentials of the context KubeGlass made the first
// time: rotating a token piled up prod-2, prod-3 and left the old one.
func TestImportInto_ReplacesTheCredentialsOfTheContextKubeGlassMade(t *testing.T) {
	t.Parallel()
	const sa = "system:serviceaccount:ci:deployer"
	cfg := connectedFile("prod", "https://prod", sa, "old")

	got := importInto(cfg, []*api.Config{plainFile("prod", "https://prod", "new")}, map[string]Checked{"prod": {User: sa}})

	if server, token := reaches(t, cfg, "prod"); server != "https://prod" || token != "new" {
		t.Errorf("prod reaches %s with %s, want the new token", server, token)
	}
	if len(cfg.Contexts) != 1 || len(cfg.AuthInfos) != 1 || len(cfg.Clusters) != 1 {
		t.Errorf("%d contexts, %d users, %d clusters, want one of each", len(cfg.Contexts), len(cfg.AuthInfos), len(cfg.Clusters))
	}
	if !reflect.DeepEqual(got.Replaced, []string{"prod"}) || len(got.Renamed) != 0 || got.SavedName(0, "prod") != "prod" {
		t.Errorf("replaced %v, renamed %+v, saved as %s; want prod replaced in place", got.Replaced, got.Renamed, got.SavedName(0, "prod"))
	}
	if user := connectedUser(cfg.Contexts["prod"]); user != sa {
		t.Errorf("prod is marked for %q, want %s", user, sa)
	}
}

// Anything else keeps the context there and saves the new one beside it:
// a mark the imported file holds above all, which says nothing of whose
// credentials it holds. That one isn't saved.
func TestImportInto_KeepsAContextKubeGlassDidntMakeForTheSameUser(t *testing.T) {
	t.Parallel()
	const sa = "system:serviceaccount:ci:deployer"
	checked := map[string]Checked{"prod": {User: sa}}
	for _, tc := range []struct {
		what     string
		existing *api.Config
		file     *api.Config
		users    map[string]Checked
	}{
		{"another user", connectedFile("prod", "https://prod", "system:serviceaccount:ci:other", "old"), plainFile("prod", "https://prod", "new"), checked},
		{"another server", connectedFile("prod", "https://prod-eu", sa, "old"), plainFile("prod", "https://prod", "new"), checked},
		{"not made by KubeGlass", plainFile("prod", "https://prod", "old"), plainFile("prod", "https://prod", "new"), checked},
		{"marked by the file, not checked", connectedFile("prod", "https://prod", sa, "old"), connectedFile("prod", "https://prod", sa, "new"), nil},
	} {
		got := importInto(tc.existing, []*api.Config{tc.file}, tc.users)
		if len(got.Replaced) != 0 || got.SavedName(0, "prod") != "prod-2" {
			t.Errorf("%s: replaced %v, saved as %s; want prod-2 beside prod", tc.what, got.Replaced, got.SavedName(0, "prod"))
		}
		if _, token := reaches(t, tc.existing, "prod"); token != "old" {
			t.Errorf("%s: prod sends %s, want its own token", tc.what, token)
		}
		if user, want := connectedUser(tc.existing.Contexts["prod-2"]), tc.users["prod"].User; user != want {
			t.Errorf("%s: prod-2 is marked for %q, want %q", tc.what, user, want)
		}
	}
}

// The mark survives the kubeconfig file.
func TestMarkConnected_IsKeptInTheFile(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "config")
	if err := clientcmd.WriteToFile(*connectedFile("prod", "https://prod", "alice@example.com", "t"), path); err != nil {
		t.Fatal(err)
	}
	cfg, err := clientcmd.LoadFromFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if user := connectedUser(cfg.Contexts["prod"]); user != "alice@example.com" {
		t.Errorf("user = %q, want alice@example.com", user)
	}
}

// Replacing the credentials keeps the rest of the context: its other
// extensions (Headlamp's name for it), its namespace unless the new one
// names one, and the file each entry came from. The replace dropped
// Headlamp's name, kept the old namespace while the answer showed the
// new one, and wrote the new entries without their file, so with
// KUBECONFIG=a:b the old token stayed in b.
func TestImportInto_AReplaceKeepsTheRestOfTheContext(t *testing.T) {
	t.Parallel()
	const sa = "system:serviceaccount:ci:deployer"
	for _, tc := range []struct{ namespace, want string }{{"", "team-a"}, {"ops", "ops"}} {
		cfg := connectedFile("prod", "https://prod", sa, "old")
		ctx := cfg.Contexts["prod"]
		ctx.Namespace = "team-a"
		ctx.Extensions[headlampExtension] = &runtime.Unknown{Raw: []byte(`{"customName":"Production"}`), ContentType: runtime.ContentTypeJSON}
		cfg.Clusters["prod-cluster"].LocationOfOrigin = "/home/me/.kube/b"
		cfg.AuthInfos["prod-user"].LocationOfOrigin = "/home/me/.kube/b"
		importInto(cfg, []*api.Config{plainFile("prod", "https://prod", "new")}, map[string]Checked{"prod": {User: sa, Namespace: tc.namespace}})

		ctx = cfg.Contexts["prod"]
		if ctx.Namespace != tc.want || KubeconfigDisplayName(ctx) != "Production" || connectedUser(ctx) != sa {
			t.Errorf("new namespace %q: prod has namespace %q, name %q, mark %q; want %s, Production, %s",
				tc.namespace, ctx.Namespace, KubeconfigDisplayName(ctx), connectedUser(ctx), tc.want, sa)
		}
		if c, u := cfg.Clusters["prod-cluster"], cfg.AuthInfos["prod-user"]; c.LocationOfOrigin != "/home/me/.kube/b" || u.LocationOfOrigin != "/home/me/.kube/b" || u.Token != "new" {
			t.Errorf("cluster from %q, user from %q with %q; want both from /home/me/.kube/b, the new token", c.LocationOfOrigin, u.LocationOfOrigin, u.Token)
		}
	}
}

// With KUBECONFIG naming two files, the new token goes to the file the
// context's user came from.
func TestImportConnected_WritesToTheFileTheEntryCameFrom(t *testing.T) {
	const sa = "system:serviceaccount:ci:deployer"
	dir := t.TempDir()
	a, b := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	if err := clientcmd.WriteToFile(*api.NewConfig(), a); err != nil {
		t.Fatal(err)
	}
	if err := clientcmd.WriteToFile(*connectedFile("prod", "https://prod", sa, "old"), b); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", a+string(filepath.ListSeparator)+b)

	got, err := ImportConnected(plainFile("prod", "https://prod", "new"), map[string]Checked{"prod": {User: sa}})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got.Replaced, []string{"prod"}) {
		t.Fatalf("replaced %v, want prod", got.Replaced)
	}
	inB, err := clientcmd.LoadFromFile(b)
	if err != nil {
		t.Fatal(err)
	}
	if u := inB.AuthInfos["prod-user"]; u == nil || u.Token != "new" {
		t.Errorf("b holds user %+v, want the new token", u)
	}
	inA, err := clientcmd.LoadFromFile(a)
	if err != nil {
		t.Fatal(err)
	}
	if len(inA.AuthInfos) != 0 || len(inA.Clusters) != 0 {
		t.Errorf("a holds %v and %v, want nothing", inA.AuthInfos, inA.Clusters)
	}
}
