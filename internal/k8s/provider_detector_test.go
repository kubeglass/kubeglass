// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"slices"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

// NewProviderDetector / UpdateClient / Info

func TestNewProviderDetector(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, nil)
	if pd == nil {
		t.Fatal("NewProviderDetector returned nil")
	}
	if pd.client != cs {
		t.Error("client not set")
	}
	if pd.Info() != nil {
		t.Error("Info() should be nil before Detect is called")
	}
}

func TestProviderDetector_UpdateClient(t *testing.T) {
	t.Parallel()
	cs1 := fake.NewSimpleClientset()
	cs2 := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs1, nil)

	pd.UpdateClient(cs2)

	pd.mu.RLock()
	defer pd.mu.RUnlock()
	if pd.client != cs2 {
		t.Error("UpdateClient did not swap client")
	}
}

func TestProviderDetector_Detect_Generic(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, nil)

	info, err := pd.Detect(context.Background())
	if err != nil {
		t.Fatalf("Detect() error: %v", err)
	}
	if info == nil {
		t.Fatal("Detect() returned nil info")
	}
	if info.Provider != ProviderGeneric {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderGeneric)
	}
	// After Detect, Info() should return the cached result.
	if pd.Info() == nil {
		t.Error("Info() should not be nil after Detect")
	}
	if pd.Info().Provider != ProviderGeneric {
		t.Errorf("cached Provider = %q, want %q", pd.Info().Provider, ProviderGeneric)
	}
}

// Argo CD installed after KubeGlass started stayed missing from the cluster
// KubeGlass started on: its detection ran once, though discovery found the
// new API group within five minutes. Info detects again, in the
// background, when discovery's groups differ from the detected ones.
func TestProviderDetector_Info_DetectsAgainWhenTheGroupsChange(t *testing.T) {
	t.Parallel()
	disc := newTestDiscovery(t, nil, []APIGroupInfo{{Name: "apps", PreferredVersion: "v1"}})
	pd := NewProviderDetector(fake.NewSimpleClientset(), disc)
	if _, err := pd.Detect(context.Background()); err != nil {
		t.Fatal(err)
	}
	first := pd.Info()
	if first.HasArgoCD {
		t.Fatal("HasArgoCD before Argo CD is installed")
	}
	// The same groups: no detection, the same answer.
	if again := pd.Info(); again != first {
		t.Fatal("Info detected again with the same groups")
	}

	// Argo CD is installed and a group goes, as many groups as before, and
	// discovery's refresh finds them.
	disc.mu.Lock()
	disc.groups = []APIGroupInfo{{Name: "argoproj.io", PreferredVersion: "v1alpha1"}}
	disc.resources = []APIResource{{Group: "argoproj.io", Version: "v1alpha1", Name: "applications", Kind: "Application", Namespaced: true}}
	disc.mu.Unlock()

	// The answer at hand comes back at once; the new one follows.
	if got := pd.Info(); got != first {
		t.Fatal("Info waited for the detection")
	}
	deadline := time.Now().Add(5 * time.Second)
	for !pd.Info().HasArgoCD {
		if time.Now().After(deadline) {
			t.Fatal("HasArgoCD still false after discovery found argoproj.io")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got := pd.Info().AvailableAPIGroups; !slices.Equal(got, []string{"argoproj.io"}) {
		t.Errorf("AvailableAPIGroups = %v, want [argoproj.io]", got)
	}

	// Argo CD is removed again, leaving fewer groups.
	disc.mu.Lock()
	disc.groups = append(disc.groups, APIGroupInfo{Name: "apps", PreferredVersion: "v1"})
	disc.mu.Unlock()
	waitFor(t, func() bool { return len(pd.Info().AvailableAPIGroups) == 2 })
	disc.mu.Lock()
	disc.groups, disc.resources = disc.groups[1:], nil
	disc.mu.Unlock()
	waitFor(t, func() bool { return !pd.Info().HasArgoCD })
}

// waitFor waits up to five seconds for ok.
func waitFor(t *testing.T, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal("not so after 5s")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Discovery with no groups, as before its first refresh or after a failed
// one, is no reason to detect again: the cluster keeps what it was found to have.
func TestProviderDetector_Info_KeepsItsAnswerWithoutGroups(t *testing.T) {
	t.Parallel()
	disc := newTestDiscovery(t, nil, []APIGroupInfo{{Name: "argoproj.io"}})
	disc.resources = []APIResource{{Group: "argoproj.io", Name: "applications"}}
	pd := NewProviderDetector(fake.NewSimpleClientset(), disc)
	if _, err := pd.Detect(context.Background()); err != nil {
		t.Fatal(err)
	}
	first := pd.Info()
	disc.mu.Lock()
	disc.groups, disc.resources = nil, nil
	disc.mu.Unlock()
	if pd.Info() != first || pd.redetecting.Load() {
		t.Fatal("Info detected again from empty discovery")
	}
	if !pd.Info().HasArgoCD {
		t.Error("HasArgoCD lost")
	}
}

// detectFromNodes

func TestDetectFromNodes_EKS(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "ip-10-0-1-50.ec2.internal",
			Labels: map[string]string{"eks.amazonaws.com/nodegroup": "main"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderEKS {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderEKS)
	}
	if info.NodeCount != 1 {
		t.Errorf("NodeCount = %d, want 1", info.NodeCount)
	}
}

func TestDetectFromNodes_GKE(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "gke-cluster-pool-abc",
			Labels: map[string]string{"cloud.google.com/gke-nodepool": "default"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderGKE {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderGKE)
	}
}

func TestDetectFromNodes_AKS(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "aks-nodepool-abc",
			Labels: map[string]string{"kubernetes.azure.com/cluster": "my-cluster"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderAKS {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderAKS)
	}
}

func TestDetectFromNodes_Minikube(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "minikube",
			Labels: map[string]string{},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderMinikube {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderMinikube)
	}
}

func TestDetectFromNodes_Kind(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "my-kind-control-plane",
			Labels: map[string]string{"io.x-k8s.kind.cluster": "my-kind"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderKind {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderKind)
	}
}

func TestDetectFromNodes_DockerDesktop(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "docker-desktop",
			Labels: map[string]string{},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderDockerDesktop {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderDockerDesktop)
	}
}

func TestDetectFromNodes_Rancher(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "rancher-node-1",
			Labels: map[string]string{"rke.cattle.io/machine": "yes"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderRancher {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderRancher)
	}
}

func TestDetectFromNodes_OKE(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "oke-node-1",
			Labels: map[string]string{"oke.oraclecloud.com/cluster.id": "abc123"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderOKE {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderOKE)
	}
}

func TestDetectFromNodes_DOKS(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "do-node-1",
			Labels: map[string]string{"doks.digitalocean.com/node-pool": "main"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderDOKS {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderDOKS)
	}
}

func TestDetectFromNodes_LKE(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "lke-node-1",
			Labels: map[string]string{"lke.linode.com/pool-id": "pool1"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderLKE {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderLKE)
	}
}

func TestDetectFromNodes_Civo(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "civo-node-1",
			Labels: map[string]string{"kubernetes.civo.com/cluster-id": "abc"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderCivo {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderCivo)
	}
}

func TestDetectFromNodes_VKE(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "vke-node-1",
			Labels: map[string]string{"vke.vultr.com/node-pool": "pool1"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderVKE {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderVKE)
	}
}

func TestDetectFromNodes_Scaleway(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "scw-node-1",
			Labels: map[string]string{"k8s.scaleway.com/cluster": "abc"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderScaleway {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderScaleway)
	}
}

func TestDetectFromNodes_K3d(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "k3d-mycluster-server-0",
			Labels: map[string]string{"k3d.io/cluster": "mycluster"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderK3d {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderK3d)
	}
}

func TestDetectFromNodes_OrbStack(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "orbstack",
			Labels: map[string]string{},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderOrbStack {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderOrbStack)
	}
}

func TestDetectFromNodes_RancherDesktop(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "rancher-desktop-node",
			Labels: map[string]string{},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderRancherDesktop {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderRancherDesktop)
	}
}

func TestDetectFromNodes_Podman(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "podman-machine-default",
			Labels: map[string]string{},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderPodmanDesktop {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderPodmanDesktop)
	}
}

func TestDetectFromNodes_Colima(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "colima",
			Labels: map[string]string{},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderColima {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderColima)
	}
}

func TestDetectFromNodes_Talos(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "talos-node-1",
			Labels: map[string]string{"talos.dev/version": "1.5.0"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderTalos {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderTalos)
	}
}

func TestDetectFromNodes_Karpenter(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "karpenter-node",
			Labels: map[string]string{"karpenter.sh/nodepool": "default"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderEKS {
		t.Errorf("Provider = %q, want %q (karpenter implies EKS)", info.Provider, ProviderEKS)
	}
}

func TestDetectFromNodes_Generic(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "worker-1",
			Labels: map[string]string{},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderGeneric {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderGeneric)
	}
	if info.NodeCount != 1 {
		t.Errorf("NodeCount = %d, want 1", info.NodeCount)
	}
}

func TestDetectFromNodes_NoNodes(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{Provider: ProviderGeneric, AvailableAPIGroups: []string{}}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderGeneric {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderGeneric)
	}
	if info.NodeCount != 0 {
		t.Errorf("NodeCount = %d, want 0", info.NodeCount)
	}
}

// countNamespaces

func TestCountNamespaces_Empty(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{}

	pd.countNamespaces(context.Background(), info)

	if info.NamespaceCount != 0 {
		t.Errorf("NamespaceCount = %d, want 0", info.NamespaceCount)
	}
}

func TestCountNamespaces_WithNamespaces(t *testing.T) {
	t.Parallel()
	ns1 := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "default"}}
	ns2 := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "kube-system"}}
	ns3 := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "my-app"}}
	cs := fake.NewSimpleClientset(ns1, ns2, ns3)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{}

	pd.countNamespaces(context.Background(), info)

	// fake clientset doesn't support Limit, so all 3 are returned
	if info.NamespaceCount < 1 {
		t.Errorf("NamespaceCount = %d, want >= 1", info.NamespaceCount)
	}
}

// ARO / ROSA special paths

func TestDetectFromNodes_ARO(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name:   "aro-node-1",
			Labels: map[string]string{"kubernetes.azure.com/cluster": "aro-cluster"},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{
		Provider:           ProviderOpenShift,
		IsOpenShift:        true,
		AvailableAPIGroups: []string{},
	}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderARO {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderARO)
	}
}

func TestDetectFromNodes_ROSA(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name: "rosa-node-1",
			Labels: map[string]string{
				"eks.amazonaws.com/nodegroup": "rosa-pool",
			},
		},
	}
	cs := fake.NewSimpleClientset(node)
	pd := NewProviderDetector(cs, nil)
	info := &ClusterInfo{
		Provider:           ProviderOpenShift,
		IsOpenShift:        true,
		AvailableAPIGroups: []string{},
	}

	pd.detectFromNodes(context.Background(), info)

	if info.Provider != ProviderROSA {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderROSA)
	}
}

// detectFromAPIGroups with nil discovery

func TestDetectFromAPIGroups_NilDiscovery(t *testing.T) {
	t.Parallel()
	pd := &ProviderDetector{}
	info := &ClusterInfo{Provider: ProviderGeneric}

	// Should not panic.
	pd.detectFromAPIGroups(info)

	if info.Provider != ProviderGeneric {
		t.Errorf("Provider = %q, want %q", info.Provider, ProviderGeneric)
	}
}
