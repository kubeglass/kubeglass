// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"sync"

	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

// kubeconfigMu serializes kubeconfig writes from this process, so two
// imports running at once cannot overwrite each other's entries.
var kubeconfigMu sync.Mutex

// LoadKubeconfig is the kubeconfig file KubeGlass writes, as it is now.
func LoadKubeconfig() (*api.Config, error) {
	cfg, err := clientcmd.NewDefaultPathOptions().GetStartingConfig()
	if err != nil {
		return nil, fmt.Errorf("load kubeconfig: %w", err)
	}
	return cfg, nil
}

// UpdateKubeconfig loads the kubeconfig file, lets fn change it, and writes
// it back. If fn returns an error nothing is written.
func UpdateKubeconfig(fn func(cfg *api.Config) error) error {
	kubeconfigMu.Lock()
	defer kubeconfigMu.Unlock()

	access := clientcmd.NewDefaultPathOptions()
	cfg, err := access.GetStartingConfig()
	if err != nil {
		return fmt.Errorf("load kubeconfig: %w", err)
	}
	if err := fn(cfg); err != nil {
		return err
	}
	if err := clientcmd.ModifyConfig(access, *cfg, false); err != nil {
		return fmt.Errorf("write kubeconfig: %w", err)
	}
	return nil
}

// RenamedEntry is an imported context, or a cluster or user one names, that
// ImportKubeconfigs saved under another name than the imported file gives
// it, because the kubeconfig has a different entry by that name.
type RenamedEntry struct {
	// Context is the name the context is saved under.
	Context string `json:"context"`
	// Kind is "context", "cluster" or "user".
	Kind string `json:"kind"`
	From string `json:"from"`
	To   string `json:"to"`
}

// KubeconfigImport says where ImportKubeconfigs saved what it imported.
type KubeconfigImport struct {
	// Saved holds, for each imported file in order, the name each of its
	// contexts is saved under.
	Saved []map[string]string
	// Renamed lists the entries saved under another name than their own.
	Renamed []RenamedEntry
	// Replaced lists the contexts KubeGlass had made for the same user at
	// the same server whose credentials the import replaced.
	Replaced []string
	// Namespaces holds the namespace each replaced context has now: its
	// own, unless the new one asked for another.
	Namespaces map[string]string
}

// Checked is what the check of a context added by token or SSO found, for
// ImportConnected.
type Checked struct {
	// User is whom the cluster knows the context's credentials as.
	User string
	// Namespace is the namespace asked for, "" when none was: a context
	// whose credentials are replaced then keeps its own.
	Namespace string
}

// SavedName is the name the context name of file i is saved under, or name
// itself when the import didn't have it.
func (ki *KubeconfigImport) SavedName(i int, name string) string {
	if ki != nil && i < len(ki.Saved) {
		if saved, ok := ki.Saved[i][name]; ok {
			return saved
		}
	}
	return name
}

// ImportKubeconfigs adds the contexts of each file to the kubeconfig file,
// with the clusters and users they name, and changes nothing a context
// already there points at.
//
// An entry whose name the kubeconfig (or an earlier file of the same
// import) gives a different entry, or that one of its contexts names
// though the entry is gone, is saved under another name: a cluster as
// <context>-cluster and a user as <context>-user, with -2, -3 and so on
// until the name is free, and the context then names them. Entries equal to
// the one of their name, apart from where each was loaded from, are the same
// entry, so importing a file again changes nothing. A context whose name is
// taken by a different context that names a cluster and a user the
// kubeconfig has is saved as <context>-2 and so on; one whose cluster or user
// is gone can't work, and is replaced. A context that names a cluster or user
// its file lacks keeps the name, so a fragment can point at entries already
// in the kubeconfig. A context's kubeglass extension, the mark of a context
// KubeGlass made (ImportConnected), is dropped: a file says what it likes
// of whose credentials it holds.
func ImportKubeconfigs(files ...*api.Config) (*KubeconfigImport, error) {
	return importFiles(files, nil)
}

// ImportConnected imports f as ImportKubeconfigs does, for a cluster added
// by token or SSO: checked holds, for each context of f whose check found
// whom the cluster knows its credentials as, what it found. Such a context
// is marked as KubeGlass's for the user, and when the kubeconfig has the
// context KubeGlass made for the same user at the same server, that one
// keeps its name and gets the new credentials (Replaced).
func ImportConnected(f *api.Config, checked map[string]Checked) (*KubeconfigImport, error) {
	return importFiles([]*api.Config{f}, checked)
}

func importFiles(files []*api.Config, checked map[string]Checked) (*KubeconfigImport, error) {
	var out *KubeconfigImport
	err := UpdateKubeconfig(func(cfg *api.Config) error {
		out = importInto(cfg, files, checked)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func importInto(cfg *api.Config, files []*api.Config, checked map[string]Checked) *KubeconfigImport {
	out := &KubeconfigImport{Saved: make([]map[string]string, len(files))}
	for i, f := range files {
		out.Saved[i] = map[string]string{}
		if f == nil {
			continue
		}
		// One file's contexts that name the same cluster or user share it.
		clusters := map[string]string{}
		users := map[string]string{}
		var renamed []RenamedEntry
		for _, name := range slices.Sorted(maps.Keys(f.Contexts)) {
			def := f.Contexts[name]
			if def == nil {
				continue
			}
			ctx := def.DeepCopy()
			// The mark comes from the check alone (checked), never from
			// the file.
			delete(ctx.Extensions, connectedExtension)
			if len(ctx.Extensions) == 0 {
				ctx.Extensions = nil
			}
			check := checked[name]
			user := check.User
			markConnected(ctx, user)
			// The context KubeGlass made for the same user at the same
			// server, when a cluster is added again: its credentials are
			// replaced in place.
			if existing, ok := cfg.Contexts[name]; ok && user != "" && replacesCredentials(cfg, existing, f, def, user) {
				replaceCredentials(cfg, existing, f.Clusters[def.Cluster], f.AuthInfos[def.AuthInfo], check.Namespace, user)
				out.Saved[i][name] = name
				out.Replaced = append(out.Replaced, name)
				if out.Namespaces == nil {
					out.Namespaces = map[string]string{}
				}
				out.Namespaces[name] = existing.Namespace
				continue
			}
			// A context of this name that can't work is replaced, so the
			// names it holds are free for this one.
			if existing, ok := cfg.Contexts[name]; ok && !contextWorks(cfg, existing) {
				delete(cfg.Contexts, name)
			}
			if cluster, ok := f.Clusters[def.Cluster]; ok && cluster != nil {
				saved, seen := clusters[def.Cluster]
				if !seen {
					saved = place(cfg.Clusters, def.Cluster, suffixed(name+"-cluster"), cluster, sameCluster, clusterNamed(cfg))
					clusters[def.Cluster] = saved
					if saved != def.Cluster {
						renamed = append(renamed, RenamedEntry{Context: name, Kind: "cluster", From: def.Cluster, To: saved})
					}
				}
				ctx.Cluster = saved
			}
			if user, ok := f.AuthInfos[def.AuthInfo]; ok && user != nil {
				saved, seen := users[def.AuthInfo]
				if !seen {
					saved = place(cfg.AuthInfos, def.AuthInfo, suffixed(name+"-user"), user, sameUser, userNamed(cfg))
					users[def.AuthInfo] = saved
					if saved != def.AuthInfo {
						renamed = append(renamed, RenamedEntry{Context: name, Kind: "user", From: def.AuthInfo, To: saved})
					}
				}
				ctx.AuthInfo = saved
			}
			saved := place(cfg.Contexts, name, func(n int) string { return fmt.Sprintf("%s-%d", name, n+2) }, ctx, sameContext, nil)
			out.Saved[i][name] = saved
			if saved != name {
				out.Renamed = append(out.Renamed, RenamedEntry{Context: saved, Kind: "context", From: name, To: saved})
			}
		}
		// The cluster and user entries name the context as it is saved.
		for _, r := range renamed {
			r.Context = out.Saved[i][r.Context]
			out.Renamed = append(out.Renamed, r)
		}
	}
	return out
}

// suffixed gives base, then base-2, base-3 and so on.
func suffixed(base string) func(n int) string {
	return func(n int) string {
		if n == 0 {
			return base
		}
		return fmt.Sprintf("%s-%d", base, n+1)
	}
}

// place stores entry in m under name, or under the first of next(0),
// next(1)... that is free, and returns the name. A name whose entry is the
// same as entry is taken as it is. A name with no entry is free unless
// named says something still uses it.
func place[T any](m map[string]T, name string, next func(n int) string, entry T, same func(a, b T) bool, named func(string) bool) string {
	for n := -1; ; n++ {
		candidate := name
		if n >= 0 {
			candidate = next(n)
		}
		cur, ok := m[candidate]
		if !ok {
			if named != nil && named(candidate) {
				continue
			}
			m[candidate] = entry
			return candidate
		}
		if same(cur, entry) {
			return candidate
		}
	}
}

// clusterNamed and userNamed say whether a context of cfg names a cluster
// or a user, whether or not cfg has its entry: one whose entry is gone (as
// after kubectl config delete-cluster) would reach whatever is saved under
// that name next.
func clusterNamed(cfg *api.Config) func(string) bool {
	return func(name string) bool {
		for _, c := range cfg.Contexts {
			if c != nil && c.Cluster == name {
				return true
			}
		}
		return false
	}
}

func userNamed(cfg *api.Config) func(string) bool {
	return func(name string) bool {
		for _, c := range cfg.Contexts {
			if c != nil && c.AuthInfo == name {
				return true
			}
		}
		return false
	}
}

// contextWorks says whether the kubeconfig has the cluster and the user
// the context names.
func contextWorks(cfg *api.Config, ctx *api.Context) bool {
	if ctx == nil {
		return false
	}
	if _, ok := cfg.Clusters[ctx.Cluster]; !ok {
		return false
	}
	if ctx.AuthInfo == "" {
		return true
	}
	_, ok := cfg.AuthInfos[ctx.AuthInfo]
	return ok
}

// SameCluster reports whether two cluster entries are one as an import
// takes them: apart from the file each was read from and the extensions
// tools keep in them (KubeGlass's mark among them).
func SameCluster(a, b *api.Cluster) bool { return sameCluster(a, b) }

// SameUser is SameCluster for user entries.
func SameUser(a, b *api.AuthInfo) bool { return sameUser(a, b) }

// sameCluster, sameUser and sameContext compare entries apart from where
// each was loaded from and the extensions tools keep in them.
func sameCluster(a, b *api.Cluster) bool {
	if a == nil || b == nil {
		return a == b
	}
	x, y := *a, *b
	x.LocationOfOrigin, y.LocationOfOrigin = "", ""
	x.Extensions, y.Extensions = nil, nil
	return reflect.DeepEqual(x, y)
}

func sameUser(a, b *api.AuthInfo) bool {
	if a == nil || b == nil {
		return a == b
	}
	x, y := *a, *b
	x.LocationOfOrigin, y.LocationOfOrigin = "", ""
	x.Extensions, y.Extensions = nil, nil
	return reflect.DeepEqual(x, y)
}

func sameContext(a, b *api.Context) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.Cluster == b.Cluster && a.AuthInfo == b.AuthInfo && a.Namespace == b.Namespace
}

// connectedExtension is the context extension in which KubeGlass marks a
// context it made when a cluster was added by token or SSO, with the user
// the cluster knew the credentials as:
//
//	contexts:
//	- name: prod
//	  context:
//	    extensions:
//	    - name: kubeglass
//	      extension:
//	        user: system:serviceaccount:ci:deployer
const connectedExtension = "kubeglass"

// markConnected marks ctx as made by KubeGlass for user, so adding the
// same cluster again for that user replaces its credentials (importInto).
func markConnected(ctx *api.Context, user string) {
	if ctx == nil || user == "" {
		return
	}
	raw, err := json.Marshal(map[string]string{"user": user})
	if err != nil {
		return
	}
	if ctx.Extensions == nil {
		ctx.Extensions = map[string]runtime.Object{}
	}
	ctx.Extensions[connectedExtension] = &runtime.Unknown{Raw: raw, ContentType: runtime.ContentTypeJSON}
}

// connectedUser is the user markConnected marked ctx with, or "".
func connectedUser(ctx *api.Context) string {
	if ctx == nil {
		return ""
	}
	ext := ctx.Extensions[connectedExtension]
	if ext == nil {
		return ""
	}
	var raw []byte
	if u, ok := ext.(*runtime.Unknown); ok {
		raw = u.Raw
	} else if b, err := json.Marshal(ext); err == nil {
		raw = b
	}
	var info struct {
		User string `json:"user"`
	}
	if json.Unmarshal(raw, &info) != nil {
		return ""
	}
	return info.User
}

// replaceCredentials gives existing the cluster and user entries of a
// context added again for user. The rest of existing stays: its other
// extensions (Headlamp's name for it), its namespace unless namespace names
// one, and the file each entry was loaded from, which the kubeconfig is
// written back to (KUBECONFIG may name several).
func replaceCredentials(cfg *api.Config, existing *api.Context, cluster *api.Cluster, user *api.AuthInfo, namespace, checkedAs string) {
	cluster, user = cluster.DeepCopy(), user.DeepCopy()
	cluster.LocationOfOrigin = cfg.Clusters[existing.Cluster].LocationOfOrigin
	user.LocationOfOrigin = cfg.AuthInfos[existing.AuthInfo].LocationOfOrigin
	cfg.Clusters[existing.Cluster] = cluster
	cfg.AuthInfos[existing.AuthInfo] = user
	if namespace != "" {
		existing.Namespace = namespace
	}
	markConnected(existing, checkedAs)
}

// replacesCredentials reports whether ctx of file f, named as existing in
// cfg is and checked as user, takes existing's place: KubeGlass made
// existing for the same user at the same server, and nothing else in cfg
// uses existing's cluster or user entry, so replacing them changes no
// other context.
func replacesCredentials(cfg *api.Config, existing *api.Context, f *api.Config, ctx *api.Context, user string) bool {
	if user == "" || connectedUser(existing) != user || existing.AuthInfo == "" {
		return false
	}
	have, ok := cfg.Clusters[existing.Cluster]
	cluster, ok2 := f.Clusters[ctx.Cluster]
	if !ok || !ok2 || have == nil || cluster == nil || have.Server != cluster.Server {
		return false
	}
	if f.AuthInfos[ctx.AuthInfo] == nil || cfg.AuthInfos[existing.AuthInfo] == nil {
		return false
	}
	for _, c := range cfg.Contexts {
		if c != existing && c != nil && (c.Cluster == existing.Cluster || c.AuthInfo == existing.AuthInfo) {
			return false
		}
	}
	return true
}
