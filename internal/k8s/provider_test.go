// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"testing"
)

// TestDetectFromVersion exercises stage-1 provider detection based on the
// Kubernetes gitVersion string. Table-driven to cover all known patterns.
func TestDetectFromVersion(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name            string
		gitVersion      string
		wantProvider    ClusterProvider
		wantDisplay     string
		wantIsOpenShift bool
	}{
		{
			name:         "k3s standard version",
			gitVersion:   "v1.28.4+k3s2",
			wantProvider: ProviderK3s,
			wantDisplay:  "K3s",
		},
		{
			name:         "k3s uppercase (case insensitive)",
			gitVersion:   "v1.29.0+K3S1",
			wantProvider: ProviderK3s,
			wantDisplay:  "K3s",
		},
		{
			name:         "k0s standard",
			gitVersion:   "v1.28.3+k0s.0",
			wantProvider: ProviderK0s,
			wantDisplay:  "k0s",
		},
		{
			name:         "rke2 standard",
			gitVersion:   "v1.27.8+rke2r1",
			wantProvider: ProviderRancher,
			wantDisplay:  "Rancher RKE2",
		},
		{
			name:         "gke standard",
			gitVersion:   "v1.28.3-gke.1203000",
			wantProvider: ProviderGKE,
			wantDisplay:  "Google Kubernetes Engine",
		},
		{
			name:         "gke autopilot",
			gitVersion:   "v1.29.0-gke.100",
			wantProvider: ProviderGKE,
			wantDisplay:  "Google Kubernetes Engine",
		},
		{
			name:         "eks standard",
			gitVersion:   "v1.28.5-eks-b8cb36f",
			wantProvider: ProviderEKS,
			wantDisplay:  "Amazon EKS",
		},
		{
			name:         "aks hotfix version",
			gitVersion:   "v1.28.5-hotfix.20240119",
			wantProvider: ProviderAKS,
			wantDisplay:  "Azure Kubernetes Service",
		},
		{
			name:            "okd build",
			gitVersion:      "v1.27.8+okd-2024-01-19-100000",
			wantProvider:    ProviderOKD,
			wantDisplay:     "OKD (OpenShift Origin)",
			wantIsOpenShift: true,
		},
		{
			name:         "microk8s in build metadata",
			gitVersion:   "v1.28.3-microk8s",
			wantProvider: ProviderMicroK8s,
			wantDisplay:  "MicroK8s",
		},
		{
			name:         "talos version",
			gitVersion:   "v1.28.0-talos.1",
			wantProvider: ProviderTalos,
			wantDisplay:  "Talos Linux",
		},
		{
			name:            "crc build",
			gitVersion:      "v1.27.8+crc-abcdef",
			wantProvider:    ProviderCodeReady,
			wantDisplay:     "CodeReady Containers",
			wantIsOpenShift: true,
		},
		{
			name:         "generic vanilla kubernetes",
			gitVersion:   "v1.28.4",
			wantProvider: ProviderGeneric,
		},
		{
			name:         "generic upstream with build hash",
			gitVersion:   "v1.28.4+abcdef1234",
			wantProvider: ProviderGeneric,
		},
		{
			name:         "empty version string",
			gitVersion:   "",
			wantProvider: ProviderGeneric,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			pd := &ProviderDetector{}
			info := &ClusterInfo{Provider: ProviderGeneric}

			pd.detectFromVersion(info, tc.gitVersion)

			if info.Provider != tc.wantProvider {
				t.Errorf("provider = %q, want %q (version: %s)", info.Provider, tc.wantProvider, tc.gitVersion)
			}
			if tc.wantDisplay != "" && info.ProviderDisplayName != tc.wantDisplay {
				t.Errorf("displayName = %q, want %q", info.ProviderDisplayName, tc.wantDisplay)
			}
			if info.IsOpenShift != tc.wantIsOpenShift {
				t.Errorf("isOpenShift = %v, want %v", info.IsOpenShift, tc.wantIsOpenShift)
			}
		})
	}
}

// TestCapabilityProbes verifies that each capability probe in the global
// table correctly flips the corresponding ClusterInfo boolean when its
// API group is present.
func TestCapabilityProbes(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name     string
		groups   []string
		assertFn func(*ClusterInfo) bool
		field    string
	}{
		{"metrics.k8s.io -> HasMetricsServer", []string{"metrics.k8s.io"}, func(i *ClusterInfo) bool { return i.HasMetricsServer }, "HasMetricsServer"},
		{"monitoring.coreos.com -> HasPrometheus", []string{"monitoring.coreos.com"}, func(i *ClusterInfo) bool { return i.HasPrometheus }, "HasPrometheus"},
		{"networking.istio.io -> HasIstio", []string{"networking.istio.io"}, func(i *ClusterInfo) bool { return i.HasIstio }, "HasIstio"},
		{"cert-manager.io -> HasCertManager", []string{"cert-manager.io"}, func(i *ClusterInfo) bool { return i.HasCertManager }, "HasCertManager"},
		{"argoproj.io -> HasArgoCD", []string{"argoproj.io"}, func(i *ClusterInfo) bool { return i.HasArgoCD }, "HasArgoCD"},
		{"serving.knative.dev -> HasKnative", []string{"serving.knative.dev"}, func(i *ClusterInfo) bool { return i.HasKnative }, "HasKnative"},
		{"kustomize.toolkit.fluxcd.io -> HasFluxCD", []string{"kustomize.toolkit.fluxcd.io"}, func(i *ClusterInfo) bool { return i.HasFluxCD }, "HasFluxCD"},
		{"apiextensions.crossplane.io -> HasCrossplane", []string{"apiextensions.crossplane.io"}, func(i *ClusterInfo) bool { return i.HasCrossplane }, "HasCrossplane"},
		{"gateway.networking.k8s.io -> HasGatewayAPI", []string{"gateway.networking.k8s.io"}, func(i *ClusterInfo) bool { return i.HasGatewayAPI }, "HasGatewayAPI"},
		{"keda.sh -> HasKEDA", []string{"keda.sh"}, func(i *ClusterInfo) bool { return i.HasKEDA }, "HasKEDA"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			info := &ClusterInfo{}

			// Find and apply the matching probe.
			applied := false
			for _, p := range capabilityProbes {
				for _, g := range p.groups {
					for _, tg := range tc.groups {
						if g == tg {
							p.set(info)
							applied = true
						}
					}
				}
			}
			if !applied {
				t.Fatalf("no probe matched groups %v", tc.groups)
			}
			if !tc.assertFn(info) {
				t.Errorf("%s should be true after applying probe for %v", tc.field, tc.groups)
			}
		})
	}
}

// TestClusterProviderString verifies the provider type string values match
// expected JSON serialization values.
func TestClusterProviderString(t *testing.T) {
	t.Parallel()

	tests := []struct {
		provider ClusterProvider
		want     string
	}{
		{ProviderOpenShift, "openshift"},
		{ProviderEKS, "eks"},
		{ProviderAKS, "aks"},
		{ProviderGKE, "gke"},
		{ProviderK3s, "k3s"},
		{ProviderKind, "kind"},
		{ProviderMinikube, "minikube"},
		{ProviderDockerDesktop, "docker-desktop"},
		{ProviderGeneric, "kubernetes"},
		{ProviderOrbStack, "orbstack"},
		{ProviderTalos, "talos"},
	}

	for _, tc := range tests {
		t.Run(tc.want, func(t *testing.T) {
			t.Parallel()
			if string(tc.provider) != tc.want {
				t.Errorf("string(%q) = %q, want %q", tc.provider, string(tc.provider), tc.want)
			}
		})
	}
}

// TestDetectFromVersion_FirstMatchWins verifies that the switch-based
// detection has correct priority ordering.
func TestDetectFromVersion_FirstMatchWins(t *testing.T) {
	t.Parallel()

	// A version containing both "k3s" and "hotfix" should match k3s first.
	pd := &ProviderDetector{}
	info := &ClusterInfo{Provider: ProviderGeneric}
	pd.detectFromVersion(info, "v1.28.4+k3s1-hotfix.20240119")

	if info.Provider != ProviderK3s {
		t.Errorf("expected K3s to win priority over AKS, got %q", info.Provider)
	}
}

// BenchmarkDetectFromVersion measures the hot-path version string detection.
func BenchmarkDetectFromVersion(b *testing.B) {
	pd := &ProviderDetector{}
	info := &ClusterInfo{Provider: ProviderGeneric}

	b.ResetTimer()
	for range b.N {
		info.Provider = ProviderGeneric
		pd.detectFromVersion(info, "v1.28.3-gke.1203000")
	}
}
