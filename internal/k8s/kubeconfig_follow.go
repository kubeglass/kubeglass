// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

// Following the kubeconfig. kubectl reads the kubeconfig for every command,
// so people change it while KubeGlass runs: minikube and kind come back on
// another port with another CA, `aws eks update-kubeconfig` and `gcloud
// container clusters get-credentials` rewrite an entry, tokens and client
// certificates are issued again, and kubectx or `kubectl config
// delete-context` remove contexts. KubeGlass looks at the files' stat now
// and then (FollowKubeconfig) and reads them again when it changed. The
// clients of a context whose cluster or user entry changed are built again;
// those of a context that is gone are dropped, so a session on it goes back
// to the default context (api.ClientsMiddleware). Either way the clients'
// WebSockets are told (OnRetired) and their informers stop.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"

	kgmetrics "github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/util"
	"github.com/kubeglass/kubeglass/internal/version"
)

// Tunables, variables so tests can shorten them.
var (
	// kubeconfigCheckEvery is how often the follower looks at the
	// kubeconfig files' stat (FollowKubeconfigUntil).
	kubeconfigCheckEvery = time.Second
	// kubeconfigSettle is how long a change must stay as it is before
	// KubeGlass reads it. kubectl writes the file in place, and a read in
	// the middle of a write sees part of it: contexts that seem gone.
	kubeconfigSettle = 250 * time.Millisecond
	// kubeconfigRemovalConfirm is how long a change that removes contexts
	// must stay as it is before their clients are retired.
	kubeconfigRemovalConfirm = 3 * time.Second
	// kubeconfigStaleLock is how old a config.lock is when kubectl left it
	// behind (it was killed while writing): the file is read past it.
	kubeconfigStaleLock = 30 * time.Second
)

// RetiredClients are clients KubeManager stopped using: their context left
// the kubeconfig (Removed), or its cluster or user entry changed and the
// clients were built again. ID is the clients' BaseID; it is 0 for a
// removal of a context the registry held no clients for any more, which
// ends what was kept on its older ones (shells, port forwards) by name.
type RetiredClients struct {
	ID      uint64
	Context string
	Removed bool
}

// OnRetired has fn told of every RetiredClients, once the clients that
// replace them, if any, are in place: a WebSocket opened again gets those.
// fn must not block.
func (km *KubeManager) OnRetired(fn func(RetiredClients)) {
	addHook(&km.onRetired, fn)
}

// OnCurrentChanged has fn called when the current context's clients are
// replaced because the kubeconfig changed: its entry changed, or it left
// the kubeconfig and another context became the current one. Whatever was
// built from the old clients (discovery, provider detection) takes the new
// ones then. SwitchContext doesn't call it; its caller does that work.
func (km *KubeManager) OnCurrentChanged(fn func()) {
	addHook(&km.onCurrentChanged, fn)
}

func addHook[F any](p *atomic.Pointer[[]F], fn F) {
	for {
		old := p.Load()
		var next []F
		if old != nil {
			next = slices.Clone(*old)
		}
		next = append(next, fn)
		if p.CompareAndSwap(old, &next) {
			return
		}
	}
}

// fileStamp is what os.Stat says of a kubeconfig file.
type fileStamp struct {
	path string
	// info is nil when the file isn't there.
	info os.FileInfo
	// locked is set while path.lock exists: kubectl (clientcmd's
	// ModifyConfig) is writing the file. A lock older than
	// kubeconfigStaleLock is a leftover, lockLeft.
	locked   bool
	lockLeft time.Time
}

// statFiles stats the kubeconfig files in paths, and their locks. An empty
// entry (KUBECONFIG=":file") names no file.
func statFiles(paths []string, now time.Time) []fileStamp {
	out := make([]fileStamp, 0, len(paths))
	for _, p := range paths {
		if p == "" {
			continue
		}
		s := fileStamp{path: p}
		if fi, err := os.Stat(p); err == nil {
			s.info = fi
		}
		if lock, err := os.Lstat(p + ".lock"); err == nil {
			if now.Sub(lock.ModTime()) < kubeconfigStaleLock {
				s.locked = true
			} else {
				s.lockLeft = lock.ModTime()
			}
		}
		out = append(out, s)
	}
	return out
}

// sameStamps reports whether a and b say the same of the same files. A
// file replaced by a rename is another file, even with the same size and
// time.
func sameStamps(a, b []fileStamp) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		x, y := a[i], b[i]
		if x.path != y.path || x.locked != y.locked || (x.info == nil) != (y.info == nil) {
			return false
		}
		if x.info != nil && (x.info.Size() != y.info.Size() || !x.info.ModTime().Equal(y.info.ModTime()) || !os.SameFile(x.info, y.info)) {
			return false
		}
	}
	return true
}

func anyLocked(stamps []fileStamp) bool {
	return slices.ContainsFunc(stamps, func(s fileStamp) bool { return s.locked })
}

// kubeconfigView is the kubeconfig as KubeGlass last read it.
type kubeconfigView struct {
	// paths are the files read, in client-go's order (KUBECONFIG or
	// ~/.kube/config), and stamps what their stat said before the read.
	paths  []string
	stamps []fileStamp
	// prints holds each context's entryPrint; at startup only the current
	// context's, the others "" (NewKubeManager).
	prints map[string]string
}

// refreshedAuthProviderKeys are the keys of a legacy auth provider's
// config that the provider writes back into the kubeconfig as it refreshes
// a token: a refresh is the same credentials.
var refreshedAuthProviderKeys = []string{"access-token", "id-token", "refresh-token", "expiry", "expires-in", "expires-on"}

// entryPrint is a digest of what context name's clients are built from in
// cfg: its cluster entry (server, CA, TLS server name, proxy) with the
// contents of a CA file, and its user entry (token, client certificate,
// exec plugin, auth provider). ok is false when cfg has no such context.
// Client certificate and token files aren't read: client-go reads them
// again as they change.
func entryPrint(cfg *api.Config, name string) (print string, ok bool) {
	kctx, ok := cfg.Contexts[name]
	if !ok || kctx == nil {
		return "", false
	}
	h := sha256.New()
	enc := json.NewEncoder(h)
	if cl := cfg.Clusters[kctx.Cluster]; cl != nil {
		c := *cl
		c.Extensions = nil
		_ = enc.Encode(c) // a hash's Write doesn't fail
		if c.CertificateAuthority != "" {
			ca, err := os.ReadFile(c.CertificateAuthority)
			if err != nil {
				ca = []byte("unreadable: " + err.Error())
			}
			_ = enc.Encode(ca)
		}
	} else {
		_ = enc.Encode("no cluster " + kctx.Cluster)
	}
	if ai := cfg.AuthInfos[kctx.AuthInfo]; ai != nil {
		a := *ai
		a.Extensions = nil
		if a.AuthProvider != nil {
			p := *a.AuthProvider
			p.Config = maps.Clone(p.Config)
			for _, k := range refreshedAuthProviderKeys {
				delete(p.Config, k)
			}
			a.AuthProvider = &p
		}
		_ = enc.Encode(a) //nolint:gosec // G117: hashed, never written out
	} else {
		_ = enc.Encode("no user " + kctx.AuthInfo)
	}
	return hex.EncodeToString(h.Sum(nil)), true
}

func entryPrints(cfg *api.Config) map[string]string {
	prints := make(map[string]string, len(cfg.Contexts))
	for name := range cfg.Contexts {
		prints[name], _ = entryPrint(cfg, name)
	}
	return prints
}

// kubeconfigFollower serializes looks at the kubeconfig (FollowKubeconfig).
type kubeconfigFollower struct {
	mu sync.Mutex
	// next is when the next look may be (Unix nanoseconds).
	next atomic.Int64
	// pending is a change seen at pendingSince and not read yet, because
	// it is newer than kubeconfigSettle. Guarded by mu.
	pending      []fileStamp
	pendingSince time.Time
	// unreadable is the stamps of files that didn't parse, which aren't
	// read again until they change. Guarded by mu.
	unreadable []fileStamp
	// currentErr is why the current context's new clients couldn't be
	// built at the last look, logged as a warning once. Guarded by mu.
	currentErr string
	// leftLocks are the leftover locks logged, by path, with their time.
	// Guarded by mu.
	leftLocks map[string]time.Time
}

// noteLeftLocks logs once each lock kubectl left behind, which the follower
// reads past. f.mu must be held.
func (km *KubeManager) noteLeftLocks(stamps []fileStamp) {
	f := &km.follow
	for _, s := range stamps {
		if s.lockLeft.IsZero() || f.leftLocks[s.path].Equal(s.lockLeft) {
			continue
		}
		if f.leftLocks == nil {
			f.leftLocks = map[string]time.Time{}
		}
		f.leftLocks[s.path] = s.lockLeft
		km.logger.Warn().Str("lock", s.path+".lock").Time("since", s.lockLeft).Msg("A kubeconfig lock kubectl left behind is still there; KubeGlass reads the kubeconfig anyway. Remove the lock if no kubectl is writing the file")
	}
}

// FollowKubeconfig looks at the kubeconfig files for a change, at most
// every kubeconfigCheckEvery, and reads them again when one has stayed for
// kubeconfigSettle: clients whose context changed or left are retired
// (OnRetired), the current context's are built again or, when it is gone,
// another context's (OnCurrentChanged). FollowKubeconfigUntil calls it, on
// a goroutine of its own: requests never wait on the files, which can hang
// on a network mount, nor on the hooks. A manager in a cluster, or made by
// hand, has no kubeconfig to follow. It is safe for concurrent use.
func (km *KubeManager) FollowKubeconfig() {
	if km.kubeconfig.Load() == nil || time.Now().UnixNano() < km.follow.next.Load() {
		return
	}
	// The hooks run after the look, which they may start again (a
	// request's clients do).
	retired, currentChanged := km.lookAtKubeconfig()
	for _, r := range retired {
		km.retire(r)
	}
	if currentChanged {
		km.currentChanged()
	}
}

// followTick is how often FollowKubeconfigUntil calls FollowKubeconfig,
// which looks at the files only as often as it says. A variable so tests
// can make the follower look as often as they write.
var followTick = 250 * time.Millisecond

// FollowKubeconfigUntil calls FollowKubeconfig until ctx ends: the
// clients follow the kubeconfig without a request waiting on it, also
// while none comes (a page that shows only what its WebSockets bring). It
// returns at once for a manager with no kubeconfig to follow.
func (km *KubeManager) FollowKubeconfigUntil(ctx context.Context) {
	if km.kubeconfig.Load() == nil {
		return
	}
	tick := time.NewTicker(followTick)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			km.FollowKubeconfig()
		}
	}
}

// lookAtKubeconfig is FollowKubeconfig but for the hooks: it returns the
// clients retired, and whether the current context's were replaced.
func (km *KubeManager) lookAtKubeconfig() ([]RetiredClients, bool) {
	f := &km.follow
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	if now.UnixNano() < f.next.Load() {
		return nil, false // another goroutine just looked
	}
	view := km.kubeconfig.Load()
	stamps := statFiles(view.paths, now)
	km.noteLeftLocks(stamps)
	if sameStamps(stamps, view.stamps) || sameStamps(stamps, f.unreadable) {
		f.pending = nil
		f.next.Store(now.Add(kubeconfigCheckEvery).UnixNano())
		return nil, false
	}
	if f.pending == nil || !sameStamps(stamps, f.pending) {
		f.pending, f.pendingSince = stamps, now
	}
	if anyLocked(stamps) || now.Sub(f.pendingSince) < kubeconfigSettle {
		f.next.Store(now.Add(kubeconfigSettle).UnixNano())
		return nil, false
	}
	raw, err := clientcmd.NewDefaultClientConfigLoadingRules().Load()
	if !sameStamps(statFiles(view.paths, time.Now()), stamps) {
		// Written while it was read: look again once that has settled.
		f.pending = nil
		f.next.Store(now.Add(kubeconfigSettle).UnixNano())
		return nil, false
	}
	f.next.Store(now.Add(kubeconfigCheckEvery).UnixNano())
	if err != nil {
		f.pending = nil
		f.unreadable = stamps
		km.logger.Warn().Err(err).Msg("The kubeconfig changed but can't be read; KubeGlass keeps its clusters as they were until it can")
		return nil, false
	}
	f.unreadable = nil
	next := &kubeconfigView{paths: view.paths, stamps: stamps, prints: entryPrints(raw)}
	// Contexts that seem gone, or a file with none, may be a write that
	// isn't done: a tool that truncates the file and writes it again,
	// without kubectl's lock. Their shells and port forwards would end for
	// good, so the change must stay for kubeconfigRemovalConfirm; f.pending
	// keeps when it was first seen, and the next looks read it again.
	if removesContexts(view.prints, next.prints) && now.Sub(f.pendingSince) < kubeconfigRemovalConfirm {
		return nil, false
	}
	f.pending = nil
	return km.applyKubeconfig(view, next, raw)
}

// removesContexts reports whether a context with an entry in before has
// none in after.
func removesContexts(before, after map[string]string) bool {
	for name := range before {
		if _, ok := after[name]; !ok {
			return true
		}
	}
	return false
}

// applyKubeconfig compares the clients with next, the kubeconfig read
// again (raw) after prev, drops those whose entry changed or left, and
// returns them, and whether the current context's were replaced.
func (km *KubeManager) applyKubeconfig(prev, next *kubeconfigView, raw *api.Config) ([]RetiredClients, bool) {
	var retired []RetiredClients
	var dropped []*ClusterClient
	km.mu.Lock()
	// Before anything is dropped: a client built from the file as it was
	// is stored only after it was built again (GetClusterClient).
	km.kubeconfigGen.Add(1)
	km.kubeconfig.Store(next)
	current, currentPrint := km.currentContext, km.currentPrint
	for name, cc := range km.clusterRegistry {
		// The current context's are replaced below; one made by hand has
		// no entry to compare (tests).
		if name == current || cc.print == "" {
			continue
		}
		if print, ok := next.prints[name]; !ok || print != cc.print {
			delete(km.clusterRegistry, name)
			dropped = append(dropped, cc)
			retired = append(retired, RetiredClients{ID: cc.id, Context: name, Removed: !ok})
		}
	}
	// A context that left with no clients in the registry (dropped at a
	// change before, with nothing asked of it since) may still have shells
	// and port forwards kept on those: its removal is retired by name.
	for name := range prev.prints {
		if _, ok := next.prints[name]; ok || name == current {
			continue
		}
		if !slices.ContainsFunc(retired, func(r RetiredClients) bool { return r.Context == name }) {
			retired = append(retired, RetiredClients{Context: name, Removed: true})
		}
	}
	size := len(km.clusterRegistry)
	km.mu.Unlock()
	kgmetrics.ClusterRegistrySize.Set(float64(size))
	kgmetrics.ClusterRegistryEvictionsTotal.Add(float64(len(dropped)))
	for _, cc := range dropped {
		_ = closeClusterClientTransport(cc) // nothing to report: it only drops idle connections
	}

	print, ok := next.prints[current]
	if currentPrint == "" || (ok && print == currentPrint) {
		return retired, false
	}
	r, err := km.replaceCurrent(raw, current, currentPrint, !ok)
	switch {
	case errors.Is(err, errCurrentMoved):
		// Switched from meanwhile, so the loop above skipped it: compare it
		// as it compared the others.
		return append(retired, km.dropIfStale(current, next)...), false
	case err != nil:
		// A file the entry names may come a moment after the kubeconfig
		// (a CA or a client certificate): with prev's stamps, the next look
		// reads it again.
		km.kubeconfig.Store(&kubeconfigView{paths: next.paths, stamps: prev.stamps, prints: next.prints})
		log := km.logger.Debug()
		if msg := err.Error(); msg != km.follow.currentErr {
			km.follow.currentErr = msg
			log = km.logger.Warn()
		}
		log.Err(err).Str("context", current).Msg("The kubeconfig changed, but KubeGlass can't use it for the current context yet; it keeps the clients it has and tries again")
		return retired, false
	}
	km.follow.currentErr = ""
	return append(retired, r...), true
}

// dropIfStale drops the registry's clients for context name, unless it is
// the current context, when its entry in next changed or left, and returns
// them to retire.
func (km *KubeManager) dropIfStale(name string, next *kubeconfigView) []RetiredClients {
	km.mu.Lock()
	cc := km.clusterRegistry[name]
	print, ok := next.prints[name]
	if name == km.currentContext || cc == nil || cc.print == "" || (ok && print == cc.print) {
		km.mu.Unlock()
		return nil
	}
	delete(km.clusterRegistry, name)
	km.mu.Unlock()
	_ = closeClusterClientTransport(cc) // nothing to report: it only drops idle connections
	return []RetiredClients{{ID: cc.id, Context: name, Removed: !ok}}
}

// beforeReplaceCurrent, when set, runs as replaceCurrent starts (tests of
// a switch that lands meanwhile).
var beforeReplaceCurrent func()

// errCurrentMoved is replaceCurrent's error when the current context's
// clients changed while it built theirs.
var errCurrentMoved = errors.New("the current context's clients changed meanwhile")

// replaceCurrent builds the current context's clients again from raw, or,
// when it left the kubeconfig (removed), those of the context KubeGlass
// would start on now (startCandidates), and makes them the current ones,
// unless current's clients, built from an entry with wantPrint, were
// replaced meanwhile. It returns the clients replaced.
func (km *KubeManager) replaceCurrent(raw *api.Config, current, wantPrint string, removed bool) ([]RetiredClients, error) {
	names := []string{current}
	if removed {
		names = startCandidates(raw)
	}
	if beforeReplaceCurrent != nil {
		beforeReplaceCurrent()
	}
	var b *contextBuild
	var name string
	var errs []error
	for _, n := range names {
		var err error
		if b, err = buildContext(clientcmd.NewNonInteractiveClientConfig(*raw, n, &clientcmd.ConfigOverrides{}, clientcmd.NewDefaultClientConfigLoadingRules()), n); err == nil {
			name = n
			break
		}
		errs = append(errs, err)
	}
	if b == nil {
		if len(errs) == 0 {
			errs = append(errs, errors.New("the kubeconfig has no contexts"))
		}
		return nil, errors.Join(errs...)
	}
	print, _ := entryPrint(raw, name)
	km.mu.Lock()
	if km.currentContext != current || km.currentPrint != wantPrint {
		// Switched meanwhile (SwitchContext), or built again by another look.
		km.mu.Unlock()
		return nil, errCurrentMoved
	}
	retired := []RetiredClients{{ID: km.currentClientsID(), Context: km.currentContext, Removed: removed}}
	if replaced := km.setCurrentLocked(name, b, print); replaced != nil {
		// The context moved to had clients from another entry.
		retired = append(retired, RetiredClients{ID: replaced.id, Context: name})
	}
	if removed {
		delete(km.clusterRegistry, current)
	}
	km.mu.Unlock()
	if removed {
		km.logger.Warn().Str("context", current).Str("using", name).Msg("The context KubeGlass started on was removed from the kubeconfig; new sessions start on another one")
	} else {
		km.logger.Info().Str("context", name).Msg("The kubeconfig entry of the current context changed; its clients were built again")
	}
	return retired, nil
}

// setCurrentLocked makes the clients of context name, whose kubeconfig
// entry has print (entryPrint), the current ones: those the registry has
// for it when they were built from the same entry, so sessions on it keep
// their streams and one retirement covers both, else b. It returns the
// registry's entry b replaced, for the caller to retire once km.mu is
// released. km.mu must be held.
func (km *KubeManager) setCurrentLocked(name string, b *contextBuild, print string) (replaced *ClusterClient) {
	cc := km.clusterRegistry[name]
	if cc != nil && cc.print != "" && cc.print == print {
		if stream, err := streamClientsetFor(cc.id, cc.RESTConfig); err == nil {
			km.restConfig = cc.RESTConfig
			km.clientset = cc.Clientset
			km.streamClientset = stream
			km.dynamicClient = cc.DynamicClient
			km.currentContext = name
			km.currentPrint = print
			km.clientsID.Store(cc.id)
			return nil
		}
	}
	if cc != nil && cc.id != km.clientsID.Load() {
		replaced = cc
	}
	km.restConfig = b.config
	km.clientset = b.clientset
	km.streamClientset = b.stream
	km.dynamicClient = b.dynamic
	km.currentContext = name
	km.currentPrint = print
	km.clientsID.Store(nextClientsID())
	// Its config keeps the credentials: log streams, shells, port forwards
	// and per-user clients for this cluster are built from it.
	km.clusterRegistry[name] = &ClusterClient{
		Clientset:     b.clientset,
		RESTConfig:    rest.CopyConfig(b.config),
		DynamicClient: b.dynamic,
		Context:       name,
		id:            km.clientsID.Load(),
		print:         print,
	}
	return replaced
}

// retiredMemory is how long WasRetired remembers retired clients: longer
// than a WebSocket takes from taking its clients to registering.
const retiredMemory = time.Minute

// retiredMemo remembers clients retired lately, for WasRetired.
type retiredMemo struct {
	mu sync.Mutex
	at map[uint64]retiredNote
}

type retiredNote struct {
	r  RetiredClients
	at time.Time
}

func (m *retiredMemo) add(r RetiredClients, now time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.at == nil {
		m.at = map[uint64]retiredNote{}
	}
	maps.DeleteFunc(m.at, func(_ uint64, n retiredNote) bool { return now.Sub(n.at) > retiredMemory })
	m.at[r.ID] = retiredNote{r: r, at: now}
}

func (m *retiredMemo) get(id uint64, now time.Time) (RetiredClients, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	n, ok := m.at[id]
	if !ok || now.Sub(n.at) > retiredMemory {
		return RetiredClients{}, false
	}
	return n.r, true
}

// WasRetired reports whether the clients of base ID id (Clients.BaseID)
// were retired lately, and how: a WebSocket that took them just before is
// closed as the OnRetired hooks closed the others.
func (km *KubeManager) WasRetired(id uint64) (RetiredClients, bool) {
	if id == 0 {
		return RetiredClients{}, false
	}
	return km.retired.get(id, time.Now())
}

// retire stops what was kept for clients r and tells the OnRetired hooks.
func (km *KubeManager) retire(r RetiredClients) {
	if r.ID != 0 {
		km.retired.add(r, time.Now())
		km.listCache.stopBase(r.ID)
		streamClients.Delete(strconv.FormatUint(r.ID, 10))
	}
	if hooks := km.onRetired.Load(); hooks != nil {
		for _, f := range *hooks {
			f(r)
		}
	}
}

// currentChanged tells the OnCurrentChanged hooks, and checks the new
// clients at once: the health check, which may have found the old address
// down, otherwise only says the cluster is back at its next round.
func (km *KubeManager) currentChanged() {
	if hooks := km.onCurrentChanged.Load(); hooks != nil {
		for _, f := range *hooks {
			f()
		}
	}
	if cb := km.circuitBreaker; cb != nil && cb.ConsecutiveFailures() > 0 {
		util.SafeGoNamed("health-after-kubeconfig-change", func() {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if km.probeHealth(ctx) == nil {
				cb.RecordSuccess()
			}
		})
	}
}

// startCandidates are the contexts of cfg to start on, in the order to try
// them: the current context, then the others by name.
func startCandidates(cfg *api.Config) []string {
	names := make([]string, 0, len(cfg.Contexts))
	for name := range cfg.Contexts {
		if name != cfg.CurrentContext {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	if _, ok := cfg.Contexts[cfg.CurrentContext]; ok {
		names = slices.Insert(names, 0, cfg.CurrentContext)
	}
	return names
}

// contextBuild are the clients of one kubeconfig context.
type contextBuild struct {
	config    *rest.Config
	clientset kubernetes.Interface
	stream    kubernetes.Interface
	dynamic   dynamic.Interface
}

// buildContext builds the clients of the context named so in cc, with the
// transport settings every cluster client has.
func buildContext(cc clientcmd.ClientConfig, contextName string) (*contextBuild, error) {
	cfg, err := cc.ClientConfig()
	if err != nil {
		return nil, fmt.Errorf("failed to build REST config for context %q: %w", contextName, err)
	}
	return newContextBuild(cfg, contextName)
}

// newContextBuild builds the clients of context contextName from cfg,
// which it changes to have the transport settings every cluster client
// has.
func newContextBuild(cfg *rest.Config, contextName string) (*contextBuild, error) {
	detachExecPlugin(cfg)
	tuneConfig(cfg)
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return nil, fmt.Errorf("failed to create clientset for context %q: %w", contextName, err)
	}
	// Streams (logs, watches) have no timeout, so they aren't cut after
	// defaultRESTTimeout.
	streamCfg := rest.CopyConfig(cfg)
	streamCfg.Timeout = 0
	stream, err := kubernetes.NewForConfig(streamCfg)
	if err != nil {
		return nil, fmt.Errorf("failed to create streaming clientset for context %q: %w", contextName, err)
	}
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return nil, fmt.Errorf("failed to create dynamic client for context %q: %w", contextName, err)
	}
	return &contextBuild{config: cfg, clientset: cs, stream: stream, dynamic: dyn}, nil
}

// tuneConfig sets what every cluster client of KubeGlass has: the rate
// limits (SetClientRateLimits; client-go's 5 per second are far too few
// for a dashboard), the user agent, after which the API server names
// KubeGlass's writes (field manager "kubeglass"), and a request timeout.
func tuneConfig(cfg *rest.Config) {
	cfg.QPS = configuredQPS()
	cfg.Burst = configuredBurst()
	cfg.UserAgent = version.UserAgent()
	cfg.Timeout = defaultRESTTimeout
}
