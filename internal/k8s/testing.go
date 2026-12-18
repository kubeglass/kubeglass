// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"time"

	"github.com/rs/zerolog"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

// Helpers for tests in this and other packages. They are functions rather
// than methods of KubeManager, whose methods the binary keeps, so the
// linker leaves them out of it: nothing outside tests calls them.

// NewTestKubeManager returns a KubeManager suitable for unit tests.
//
// The returned manager wraps the provided fake clientset and dynamic client
// so that handler tests can exercise Kubernetes API interactions without
// connecting to a real cluster.
func NewTestKubeManager(clientset kubernetes.Interface, dynClient dynamic.Interface) *KubeManager {
	cb := NewCircuitBreaker()
	cb.RecordSuccess() // start healthy
	return &KubeManager{
		listCache:       NewListCache(),
		clientset:       clientset,
		streamClientset: clientset,
		dynamicClient:   dynClient,
		restConfig:      &rest.Config{Host: "https://localhost:6443"},
		currentContext:  "test-context",
		circuitBreaker:  cb,
		clusterRegistry: make(map[string]*ClusterClient),
		logger:          zerolog.Nop(),
	}
}

// NewTestResourceDiscovery returns discovery that found resources, as
// after a refresh.
func NewTestResourceDiscovery(resources ...APIResource) *ResourceDiscovery {
	rd := NewResourceDiscovery(nil)
	rd.resources = resources
	rd.lastRefresh = time.Now()
	return rd
}

// RegisterTestClusterClient pre-populates km's cluster registry with a fake
// cluster client. This is used by cross-cluster handler tests.
func RegisterTestClusterClient(km *KubeManager, contextName string, clientset kubernetes.Interface, dynClient dynamic.Interface) {
	km.mu.Lock()
	defer km.mu.Unlock()
	km.clusterRegistry[contextName] = &ClusterClient{
		Clientset:     clientset,
		RESTConfig:    &rest.Config{Host: "https://localhost:6443"},
		DynamicClient: dynClient,
		Context:       contextName,
		id:            nextClientsID(),
	}
}

// RegisterTestCluster adds a context to km's cluster registry whose
// clients go to the API server cfg names, such as a test server's.
func RegisterTestCluster(km *KubeManager, contextName string, cfg *rest.Config) error {
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return err
	}
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return err
	}
	km.mu.Lock()
	defer km.mu.Unlock()
	km.clusterRegistry[contextName] = &ClusterClient{Clientset: cs, RESTConfig: cfg, DynamicClient: dyn, Context: contextName, id: nextClientsID()}
	return nil
}

// UnregisterTestClusterClient removes a context RegisterTestClusterClient
// added, as if it had left the kubeconfig.
func UnregisterTestClusterClient(km *KubeManager, contextName string) {
	km.mu.Lock()
	defer km.mu.Unlock()
	delete(km.clusterRegistry, contextName)
}

// FollowKubeconfigAtOnceForTest makes FollowKubeconfig act on a change of
// the kubeconfig, a removal too, at the first look after it, until restore
// is called.
func FollowKubeconfigAtOnceForTest() (restore func()) {
	every, settle, confirm := kubeconfigCheckEvery, kubeconfigSettle, kubeconfigRemovalConfirm
	kubeconfigCheckEvery, kubeconfigSettle, kubeconfigRemovalConfirm = 0, 0, 0
	return func() { kubeconfigCheckEvery, kubeconfigSettle, kubeconfigRemovalConfirm = every, settle, confirm }
}

// RetireForTest retires clients r as a change of the kubeconfig would,
// for tests of what closes with them.
func RetireForTest(km *KubeManager, r RetiredClients) { km.retire(r) }

// SetInClusterForTest marks km as running inside a cluster, for tests of
// behavior that differs between local and in-cluster deployments.
func SetInClusterForTest(km *KubeManager, inCluster bool) {
	km.inCluster = inCluster
}

// SetTestRESTConfig replaces km's REST config, for tests that point
// per-request clients at a test server (the service proxy's, say).
func SetTestRESTConfig(km *KubeManager, cfg *rest.Config) {
	km.mu.Lock()
	defer km.mu.Unlock()
	km.restConfig = cfg
	km.clientsID.Store(nextClientsID())
}

// DisableListCacheForTest makes every list and watch of km go to the API
// server, for tests of that path.
func DisableListCacheForTest(km *KubeManager) { km.listCache = nil }

// ActingAsForTest is base's clients acting as user in groups, with cs and
// dyn as their clientsets: another identity on the same cluster, as
// ClientsFor builds, for tests of what is kept per identity.
func ActingAsForTest(base *Clients, user string, groups []string, cs kubernetes.Interface, dyn dynamic.Interface) *Clients {
	return &Clients{Context: base.Context, User: user, Groups: groups, Clientset: cs, Dynamic: dyn, Stream: cs, Config: base.Config, id: nextClientsID(), baseID: base.ID()}
}
