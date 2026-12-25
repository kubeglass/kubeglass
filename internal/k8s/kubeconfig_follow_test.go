// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"encoding/pem"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"
)

// followAtOnce makes FollowKubeconfig read a change at the first look,
// and FollowKubeconfigUntil call it every millisecond. A test that starts
// the follower waits for it to return: the cleanup writes what it reads.
func followAtOnce(t *testing.T) {
	t.Helper()
	every, settle, confirm, tick := kubeconfigCheckEvery, kubeconfigSettle, kubeconfigRemovalConfirm, followTick
	kubeconfigCheckEvery, kubeconfigSettle, kubeconfigRemovalConfirm, followTick = 0, 0, 0, time.Millisecond
	t.Cleanup(func() {
		kubeconfigCheckEvery, kubeconfigSettle, kubeconfigRemovalConfirm, followTick = every, settle, confirm, tick
	})
}

// writeFollowed writes a kubeconfig with ctx-one at serverOne and, with
// withTwo, ctx-two at serverTwo, to a temporary file renamed over path, as
// editors and kubectx do. tokenOne is ctx-one's user's token.
func writeFollowed(t *testing.T, path, serverOne, tokenOne, serverTwo string, withTwo bool) {
	t.Helper()
	two, twoCtx, twoUser := "", "", ""
	if withTwo {
		two = fmt.Sprintf("- cluster:\n    server: %s\n    insecure-skip-tls-verify: true\n  name: cluster-two\n", serverTwo)
		twoCtx = "- context:\n    cluster: cluster-two\n    user: user-two\n  name: ctx-two\n"
		twoUser = "- name: user-two\n  user:\n    token: fake-token-two\n"
	}
	yaml := fmt.Sprintf(`apiVersion: v1
kind: Config
current-context: ctx-one
clusters:
- cluster:
    server: %s
    insecure-skip-tls-verify: true
  name: cluster-one
%scontexts:
- context:
    cluster: cluster-one
    user: user-one
  name: ctx-one
%susers:
- name: user-one
  user:
    token: %s
%s`, serverOne, two, twoCtx, tokenOne, twoUser)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, path); err != nil {
		t.Fatal(err)
	}
}

// followedManager starts a manager on a kubeconfig written with
// writeFollowed, and records what its hooks are told.
func followedManager(t *testing.T) (km *KubeManager, path string, hooks *followHooks) {
	t.Helper()
	followAtOnce(t)
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	path = filepath.Join(t.TempDir(), "config")
	t.Setenv("KUBECONFIG", path)
	writeFollowed(t, path, "https://127.0.0.1:59201", "fake-token-one", "https://127.0.0.1:59202", true)
	km, err := NewKubeManager()
	if err != nil {
		t.Fatalf("NewKubeManager: %v", err)
	}
	hooks = &followHooks{}
	km.OnRetired(hooks.retired)
	km.OnCurrentChanged(hooks.currentChanged)
	return km, path, hooks
}

type followHooks struct {
	mu      sync.Mutex
	gone    []RetiredClients
	changes int
}

func (h *followHooks) retired(r RetiredClients) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.gone = append(h.gone, r)
}

func (h *followHooks) currentChanged() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.changes++
}

func (h *followHooks) seen() ([]RetiredClients, int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.gone), h.changes
}

// The cluster moved (kind made again, minikube restarted on a new port):
// the clients of the current context and of another one go to the new
// addresses, without a restart. Then a context is removed (kubectl config
// delete-context): its clients are gone, so a session on it falls back.
func TestClientsFollowTheKubeconfig(t *testing.T) {
	km, path, hooks := followedManager(t)
	cur, err := km.ClientsFor("", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	oldCurrent := cur.ID()
	two, err := km.GetClusterClient("ctx-two")
	if err != nil {
		t.Fatal(err)
	}
	oldTwo := two.id

	writeFollowed(t, path, "https://127.0.0.1:60001", "fake-token-one", "https://127.0.0.1:60002", true)
	km.FollowKubeconfig()
	cur, err = km.ClientsFor("", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	two, err = km.GetClusterClient("ctx-two")
	if err != nil {
		t.Fatal(err)
	}
	if cur.Config.Host != "https://127.0.0.1:60001" || km.RESTConfig().Host != "https://127.0.0.1:60001" {
		t.Errorf("the current context's clients use %s after the kubeconfig changed, want the new address", cur.Config.Host)
	}
	if two.RESTConfig.Host != "https://127.0.0.1:60002" {
		t.Errorf("ctx-two's client uses %s after the kubeconfig changed, want the new address", two.RESTConfig.Host)
	}
	gone, changes := hooks.seen()
	if !slices.Contains(gone, RetiredClients{ID: oldCurrent, Context: "ctx-one"}) || !slices.Contains(gone, RetiredClients{ID: oldTwo, Context: "ctx-two"}) || changes != 1 {
		t.Errorf("hooks were told %+v and %d current changes; want both old clients retired, not removed, and one change", gone, changes)
	}

	writeFollowed(t, path, "https://127.0.0.1:60001", "fake-token-one", "", false)
	km.FollowKubeconfig()
	c, err := km.GetClusterClient("ctx-two")
	if !errors.Is(err, ErrContextNotFound) {
		t.Errorf("ctx-two was removed from the kubeconfig, but GetClusterClient gave %+v, %v; want ErrContextNotFound", c, err)
	}
	if _, err := km.ClientsFor("ctx-two", "alice", nil); !errors.Is(err, ErrContextNotFound) {
		t.Errorf("ClientsFor(ctx-two) after its removal: %v, want ErrContextNotFound", err)
	}
	gone, _ = hooks.seen()
	if !slices.Contains(gone, RetiredClients{ID: two.id, Context: "ctx-two", Removed: true}) {
		t.Errorf("hooks were told %+v; want ctx-two's clients retired as removed", gone)
	}
}

// A new token for the current context's user is new credentials: the
// clients are built again with it. Writing the same file again, as
// `aws eks update-kubeconfig` does, changes nothing.
func TestClientsFollowTheKubeconfig_Credentials(t *testing.T) {
	km, path, hooks := followedManager(t)
	before, _ := km.ClientsFor("", "", nil)

	writeFollowed(t, path, "https://127.0.0.1:59201", "fake-token-one", "https://127.0.0.1:59202", true)
	km.FollowKubeconfig()
	if same, _ := km.ClientsFor("", "", nil); same.ID() != before.ID() {
		t.Errorf("the same kubeconfig written again gave new clients")
	}
	if gone, _ := hooks.seen(); len(gone) != 0 {
		t.Errorf("the same kubeconfig written again retired %+v", gone)
	}

	writeFollowed(t, path, "https://127.0.0.1:59201", "rotated-token", "https://127.0.0.1:59202", true)
	km.FollowKubeconfig()
	after, _ := km.ClientsFor("", "", nil)
	if after.Config.BearerToken != "rotated-token" {
		t.Errorf("the current clients send token %q after it was rotated, want the new one", after.Config.BearerToken)
	}
}

// When the context KubeGlass started on leaves the kubeconfig, another one
// becomes the current one: sessions have one to fall back to.
func TestClientsFollowTheKubeconfig_CurrentRemoved(t *testing.T) {
	km, path, hooks := followedManager(t)
	before, _ := km.ClientsFor("", "", nil)
	yaml := `apiVersion: v1
kind: Config
current-context: ctx-one
clusters:
- cluster:
    server: https://127.0.0.1:59202
  name: cluster-two
contexts:
- context:
    cluster: cluster-two
    user: user-two
  name: ctx-two
users:
- name: user-two
  user:
    token: fake-token-two
`
	if err := os.WriteFile(path, []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}
	km.FollowKubeconfig()
	if got := km.CurrentContext(); got != "ctx-two" {
		t.Fatalf("CurrentContext() = %q after ctx-one was removed, want ctx-two", got)
	}
	if _, err := km.GetClusterClient("ctx-one"); !errors.Is(err, ErrContextNotFound) {
		t.Errorf("GetClusterClient(ctx-one) after its removal: %v, want ErrContextNotFound", err)
	}
	gone, changes := hooks.seen()
	if !slices.Contains(gone, RetiredClients{ID: before.ID(), Context: "ctx-one", Removed: true}) || changes != 1 {
		t.Errorf("hooks were told %+v and %d changes; want ctx-one's clients retired as removed, and one change", gone, changes)
	}
}

// A file kubectl is writing (it holds config.lock) or one written a moment
// ago isn't read yet: a read in the middle of a write sees part of it, and
// contexts that seem to be gone.
func TestFollowKubeconfig_WaitsForAWriteToEnd(t *testing.T) {
	km, path, _ := followedManager(t)
	if _, err := km.GetClusterClient("ctx-two"); err != nil {
		t.Fatal(err)
	}
	kubeconfigSettle = time.Hour
	if err := os.WriteFile(path, []byte("apiVersion: v1\nkind: Config\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	km.FollowKubeconfig()
	if _, err := km.GetClusterClient("ctx-two"); err != nil {
		t.Errorf("a kubeconfig changed a moment ago was read: %v", err)
	}

	kubeconfigSettle = 0
	km.follow.next.Store(0) // the next look was an hour away
	if err := os.WriteFile(path+".lock", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	km.FollowKubeconfig()
	if _, err := km.GetClusterClient("ctx-two"); err != nil {
		t.Errorf("a kubeconfig kubectl holds the lock of was read: %v", err)
	}

	if err := os.Remove(path + ".lock"); err != nil {
		t.Fatal(err)
	}
	km.FollowKubeconfig()
	if _, err := km.GetClusterClient("ctx-two"); !errors.Is(err, ErrContextNotFound) {
		t.Errorf("GetClusterClient(ctx-two) once the write ended: %v, want ErrContextNotFound", err)
	}
}

// A kubeconfig that doesn't parse leaves the clients as they are.
func TestFollowKubeconfig_UnreadableKeepsTheClients(t *testing.T) {
	km, path, hooks := followedManager(t)
	if err := os.WriteFile(path, []byte("clusters: [\n  - oops: {\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	km.FollowKubeconfig()
	if km.CurrentContext() != "ctx-one" {
		t.Errorf("CurrentContext() = %q, want ctx-one", km.CurrentContext())
	}
	if gone, changes := hooks.seen(); len(gone) != 0 || changes != 0 {
		t.Errorf("an unreadable kubeconfig retired %+v (%d changes)", gone, changes)
	}
}

// Requests take their clients from many goroutines at once while the
// kubeconfig changes and is looked at, by the follower and by hand (go test
// -race).
func TestFollowKubeconfig_Concurrent(t *testing.T) {
	km, path, _ := followedManager(t)
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Go(func() {
			for j := range 50 {
				if (i+j)%2 == 0 {
					_, _ = km.ClientsFor("", "alice", nil)
				} else {
					_, _ = km.ClientsFor("ctx-two", "", nil)
				}
			}
		})
	}
	// The follower has to be gone before followAtOnce's cleanup puts the
	// package's timings back, which it reads.
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { km.FollowKubeconfigUntil(ctx); close(done) }()
	defer func() { cancel(); <-done }()
	for i := range 20 {
		writeFollowed(t, path, fmt.Sprintf("https://127.0.0.1:%d", 61000+i), "fake-token-one", "https://127.0.0.1:59202", i%2 == 0)
		km.FollowKubeconfig()
	}
	wg.Wait()
	writeFollowed(t, path, "https://127.0.0.1:62000", "fake-token-one", "https://127.0.0.1:62001", true)
	km.FollowKubeconfig()
	cur, err := km.ClientsFor("", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	two, err := km.GetClusterClient("ctx-two")
	if err != nil {
		t.Fatal(err)
	}
	if cur.Config.Host != "https://127.0.0.1:62000" || two.RESTConfig.Host != "https://127.0.0.1:62001" {
		t.Errorf("after the last write the clients go to %s and %s, want 62000 and 62001", cur.Config.Host, two.RESTConfig.Host)
	}
}

// A page that shows only what its WebSockets bring makes no request, and
// the kubeconfig was looked at only when one came: a removed context's
// watch went on until then. FollowKubeconfigUntil looks without requests.
func TestFollowKubeconfigUntil_FollowsWithoutRequests(t *testing.T) {
	km, path, hooks := followedManager(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() { km.FollowKubeconfigUntil(ctx); close(done) }()
	if _, err := km.GetClusterClient("ctx-two"); err != nil {
		t.Fatal(err)
	}
	writeFollowed(t, path, "https://127.0.0.1:59201", "fake-token-one", "", false)
	deadline := time.Now().Add(5 * time.Second)
	for {
		if gone, _ := hooks.seen(); len(gone) == 1 && gone[0].Removed && gone[0].Context == "ctx-two" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("ctx-two's removal wasn't followed without a request")
		}
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	<-done
}

// A writer that truncates the file and writes it again a moment later (aws
// and az don't take kubectl's lock) left an empty kubeconfig past the
// settle time: every context counted as removed, their shells ended for
// good and their port forwards stopped. A read that removes contexts, an
// empty file included, is only acted on once it has stayed so for
// kubeconfigRemovalConfirm.
func TestFollowKubeconfig_ConfirmsARemoval(t *testing.T) {
	km, path, hooks := followedManager(t)
	if _, err := km.GetClusterClient("ctx-two"); err != nil {
		t.Fatal(err)
	}
	kubeconfigRemovalConfirm = time.Hour
	if err := os.Truncate(path, 0); err != nil {
		t.Fatal(err)
	}
	km.FollowKubeconfig()
	writeFollowed(t, path, "https://127.0.0.1:59201", "fake-token-one", "", false) // ctx-two gone, for now
	km.FollowKubeconfig()
	if gone, changes := hooks.seen(); len(gone) != 0 || changes != 0 {
		t.Fatalf("a removal not yet confirmed retired %+v (%d changes)", gone, changes)
	}
	if _, err := km.GetClusterClient("ctx-two"); err != nil {
		t.Errorf("ctx-two before its removal was confirmed: %v", err)
	}

	// It stays removed: the next look past the confirmation time acts on it.
	kubeconfigRemovalConfirm = 0
	km.FollowKubeconfig()
	if gone, _ := hooks.seen(); len(gone) != 1 || gone[0].Context != "ctx-two" || !gone[0].Removed {
		t.Errorf("once confirmed: retired %+v, want ctx-two removed", gone)
	}
}

// writeContexts writes a kubeconfig with one context per name in servers,
// each with a cluster and a user of its own, renamed over path.
func writeContexts(t *testing.T, path, current string, servers map[string]string) {
	t.Helper()
	names := slices.Sorted(maps.Keys(servers))
	y := "apiVersion: v1\nkind: Config\ncurrent-context: " + current + "\nclusters:\n"
	for _, n := range names {
		y += "- cluster:\n    server: " + servers[n] + "\n    insecure-skip-tls-verify: true\n  name: cl-" + n + "\n"
	}
	y += "contexts:\n"
	for _, n := range names {
		y += "- context:\n    cluster: cl-" + n + "\n    user: u-" + n + "\n  name: " + n + "\n"
	}
	y += "users:\n"
	for _, n := range names {
		y += "- name: u-" + n + "\n  user:\n    token: tok-" + n + "\n"
	}
	if err := os.WriteFile(path+".tmp", []byte(y), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".tmp", path); err != nil {
		t.Fatal(err)
	}
}

func contextsManager(t *testing.T, current string, servers map[string]string) (*KubeManager, string, *followHooks) {
	t.Helper()
	followAtOnce(t)
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	path := filepath.Join(t.TempDir(), "config")
	t.Setenv("KUBECONFIG", path)
	writeContexts(t, path, current, servers)
	km, err := NewKubeManager()
	if err != nil {
		t.Fatal(err)
	}
	hooks := &followHooks{}
	km.OnRetired(hooks.retired)
	km.OnCurrentChanged(hooks.currentChanged)
	return km, path, hooks
}

// A shell on rv stayed open after rv was removed: colima, the context
// KubeGlass started on, was removed first, and KubeGlass moved to rv with
// new clients over the registry's, whose ID no later look could retire. rv
// keeps the clients it had (its entry didn't change), and they are the ones
// retired when rv goes.
func TestFollowKubeconfig_TheContextMovedToKeepsItsClients(t *testing.T) {
	km, path, hooks := contextsManager(t, "colima", map[string]string{"colima": "https://127.0.0.1:59351", "rv": "https://127.0.0.1:59352", "c": "https://127.0.0.1:59353"})
	rv, err := km.ClientsFor("rv", "", nil) // a session on rv, with a shell open
	if err != nil {
		t.Fatal(err)
	}
	writeContexts(t, path, "rv", map[string]string{"rv": "https://127.0.0.1:59352", "c": "https://127.0.0.1:59353"})
	km.FollowKubeconfig()
	if km.CurrentContext() != "rv" {
		t.Fatalf("CurrentContext() = %q, want rv", km.CurrentContext())
	}
	if now, _ := km.ClientsFor("rv", "", nil); now.BaseID() != rv.BaseID() {
		t.Errorf("rv's clients were built again (%d, were %d) though its entry didn't change", now.BaseID(), rv.BaseID())
	}
	writeContexts(t, path, "c", map[string]string{"c": "https://127.0.0.1:59353"})
	km.FollowKubeconfig()
	gone, _ := hooks.seen()
	if !slices.Contains(gone, RetiredClients{ID: rv.BaseID(), Context: "rv", Removed: true}) {
		t.Errorf("rv left the kubeconfig, but the clients its shell uses (%d) weren't retired: %+v", rv.BaseID(), gone)
	}
}

// Moving to a context whose entry changed too retires the clients the
// registry had for it.
func TestFollowKubeconfig_TheContextMovedToRetiresItsOldClients(t *testing.T) {
	km, path, hooks := contextsManager(t, "colima", map[string]string{"colima": "https://127.0.0.1:59361", "rv": "https://127.0.0.1:59362"})
	rv, _ := km.ClientsFor("rv", "", nil)
	writeContexts(t, path, "rv", map[string]string{"rv": "https://127.0.0.1:60362"})
	km.FollowKubeconfig()
	if c, _ := km.ClientsFor("", "", nil); km.CurrentContext() != "rv" || c.Config.Host != "https://127.0.0.1:60362" {
		t.Fatalf("current %q at %s, want rv at its new address", km.CurrentContext(), c.Config.Host)
	}
	if gone, _ := hooks.seen(); !slices.Contains(gone, RetiredClients{ID: rv.BaseID(), Context: "rv"}) {
		t.Errorf("rv's old clients (%d) weren't retired: %+v", rv.BaseID(), gone)
	}
}

// A switch of the server's own context while the follower built the
// current context's new clients left the context switched from on its old
// clients: the look had skipped it as the current one, and gave up on it.
func TestFollowKubeconfig_SwitchWhileTheCurrentContextIsBuilt(t *testing.T) {
	km, path, _ := contextsManager(t, "a", map[string]string{"a": "https://127.0.0.1:59371", "b": "https://127.0.0.1:59372"})
	writeContexts(t, path, "a", map[string]string{"a": "https://127.0.0.1:60371", "b": "https://127.0.0.1:59372"})
	beforeReplaceCurrent = func() {
		beforeReplaceCurrent = nil
		if err := km.SwitchContext("b"); err != nil {
			t.Error(err)
		}
	}
	t.Cleanup(func() { beforeReplaceCurrent = nil })
	km.FollowKubeconfig()
	cc, err := km.GetClusterClient("a")
	if err != nil {
		t.Fatal(err)
	}
	if cc.RESTConfig.Host != "https://127.0.0.1:60371" {
		t.Errorf("after a switch raced the follower, context a's clients go to %s", cc.RESTConfig.Host)
	}
}

// The current context's new entry named a CA file written a moment after
// the kubeconfig (as minikube writes its certificates): the clients
// couldn't be built yet, and the follower didn't try again until the
// kubeconfig changed once more, so KubeGlass stayed on the old address. It
// reads the file again at its next looks until the clients can be built.
func TestFollowKubeconfig_TriesTheCurrentContextAgain(t *testing.T) {
	km, path, _ := followedManager(t)
	srv := httptest.NewTLSServer(http.NotFoundHandler())
	defer srv.Close()
	ca := filepath.Join(filepath.Dir(path), "ca.crt")
	yaml := "apiVersion: v1\nkind: Config\ncurrent-context: ctx-one\nclusters:\n" +
		"- cluster:\n    server: https://127.0.0.1:60201\n    certificate-authority: " + ca + "\n  name: cluster-one\n" +
		"contexts:\n- context:\n    cluster: cluster-one\n    user: user-one\n  name: ctx-one\n" +
		"users:\n- name: user-one\n  user:\n    token: fake-token-one\n"
	if err := os.WriteFile(path+".tmp", []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".tmp", path); err != nil {
		t.Fatal(err)
	}
	km.FollowKubeconfig()
	if got := km.RESTConfig().Host; got != "https://127.0.0.1:59201" {
		t.Fatalf("clients go to %s before the CA file is there, want the old ones kept", got)
	}
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	km.FollowKubeconfig()
	if got := km.RESTConfig().Host; got != "https://127.0.0.1:60201" {
		t.Errorf("clients go to %s once the CA file is there, want the new address", got)
	}
}

// A config.lock that kubectl left behind (it was killed while writing)
// stopped the follower for good, with nothing in the log. A lock older than
// kubeconfigStaleLock is a leftover: the file is read past it.
func TestFollowKubeconfig_ReadsPastALeftOverLock(t *testing.T) {
	km, path, _ := followedManager(t)
	if err := os.WriteFile(path+".lock", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(path+".lock", old, old); err != nil {
		t.Fatal(err)
	}
	writeFollowed(t, path, "https://127.0.0.1:60211", "fake-token-one", "https://127.0.0.1:59202", true)
	km.FollowKubeconfig()
	if got := km.RESTConfig().Host; got != "https://127.0.0.1:60211" {
		t.Errorf("with an hour-old config.lock, the clients still go to %s", got)
	}
}

// KUBECONFIG=":~/.kube/x", as `export KUBECONFIG=$KUBECONFIG:~/.kube/x`
// gives with none set before, put "" among the files: the follower then
// took a .lock in the working directory for kubectl's, and stopped.
func TestFollowKubeconfig_SkipsAnEmptyEntryInKUBECONFIG(t *testing.T) {
	followAtOnce(t)
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	path := filepath.Join(t.TempDir(), "config")
	writeFollowed(t, path, "https://127.0.0.1:59221", "fake-token-one", "", false)
	t.Setenv("KUBECONFIG", string(filepath.ListSeparator)+path)
	km, err := NewKubeManager()
	if err != nil {
		t.Fatal(err)
	}
	wd := t.TempDir()
	t.Chdir(wd)
	if err := os.WriteFile(filepath.Join(wd, ".lock"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	writeFollowed(t, path, "https://127.0.0.1:60221", "fake-token-one", "", false)
	km.FollowKubeconfig()
	if got := km.RESTConfig().Host; got != "https://127.0.0.1:60221" {
		t.Errorf("a .lock in the working directory stopped the follower: clients go to %s", got)
	}
}

// A shell on ctx-two was kept across a change of its entry, which dropped
// ctx-two's clients from the registry; no request for ctx-two came after
// (the tab had moved on). When ctx-two was removed, the registry had
// nothing to retire for it, so the shell went on. A removal is retired by
// name, with no clients ID, for a context the registry no longer holds.
func TestFollowKubeconfig_RetiresARemovalTheRegistryHasNoClientsFor(t *testing.T) {
	km, path, hooks := followedManager(t)
	if _, err := km.GetClusterClient("ctx-two"); err != nil {
		t.Fatal(err)
	}
	writeFollowed(t, path, "https://127.0.0.1:59201", "fake-token-one", "https://127.0.0.1:60202", true) // ctx-two's entry changed
	km.FollowKubeconfig()
	writeFollowed(t, path, "https://127.0.0.1:59201", "fake-token-one", "", false) // and then removed
	km.FollowKubeconfig()
	if gone, _ := hooks.seen(); !slices.Contains(gone, RetiredClients{Context: "ctx-two", Removed: true}) {
		t.Errorf("retired %+v, want ctx-two's removal by name", gone)
	}
}

// The same through Settings › Clusters › Remove (RemoveContext).
func TestRemoveContext_RetiresTheRemovalWithoutClients(t *testing.T) {
	km, path, hooks := followedManager(t)
	if _, err := km.GetClusterClient("ctx-two"); err != nil {
		t.Fatal(err)
	}
	writeFollowed(t, path, "https://127.0.0.1:59201", "fake-token-one", "https://127.0.0.1:60202", true)
	km.FollowKubeconfig()
	if err := km.RemoveContext("ctx-two"); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if gone, _ := hooks.seen(); slices.Contains(gone, RetiredClients{Context: "ctx-two", Removed: true}) {
			return
		}
		if time.Now().After(deadline) {
			gone, _ := hooks.seen()
			t.Fatalf("retired %+v, want ctx-two's removal by name", gone)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// A switch of the server's own context to b, whose entry changed a moment
// before the follower looked, wrote b's new clients over the registry's,
// built from the old entry: their streams went on, and no later look could
// retire them. They are retired as the switch replaces them.
func TestSwitchContext_RetiresTheClientsItReplaces(t *testing.T) {
	km, path, hooks := contextsManager(t, "a", map[string]string{"a": "https://127.0.0.1:59381", "b": "https://127.0.0.1:59382"})
	b, err := km.ClientsFor("b", "", nil) // a session on b, with streams open
	if err != nil {
		t.Fatal(err)
	}
	writeContexts(t, path, "a", map[string]string{"a": "https://127.0.0.1:59381", "b": "https://127.0.0.1:60382"})
	if err := km.SwitchContext("b"); err != nil { // before the follower looks
		t.Fatal(err)
	}
	if got := km.RESTConfig().Host; got != "https://127.0.0.1:60382" {
		t.Fatalf("after the switch the clients go to %s, want b's new address", got)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if gone, _ := hooks.seen(); slices.Contains(gone, RetiredClients{ID: b.BaseID(), Context: "b"}) {
			return
		}
		if time.Now().After(deadline) {
			gone, _ := hooks.seen()
			t.Fatalf("retired %+v, want b's old clients (%d)", gone, b.BaseID())
		}
		time.Sleep(10 * time.Millisecond)
	}
}
