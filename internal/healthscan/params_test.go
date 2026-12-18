// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package healthscan

import (
	"strings"
	"testing"
)

// Every finding whose message names something sends those values as
// params, which the UI words in its own language for the rule.
func TestFindingsSendTheValuesInTheirMessage(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "web-1", Namespace: "shop", Phase: "Running", OwnerKind: "ReplicaSet", OwnerName: "web-5d",
			Annotations: map[string]string{"iam.amazonaws.com/role": "web"},
			Containers: []ContainerInfo{
				{Name: "web", Image: "nginx", RunAsRoot: true, Privileged: true, HostNetwork: true},
				{Name: "side", Image: "busybox:1.36", HasSecContext: true, HasReadiness: true, HasLiveness: true, CPULimit: 1, CPURequest: 1},
			},
		}, {
			Name: "ingress-nginx-controller-7c", Namespace: "ingress-nginx", Phase: "Running", OwnerKind: "ReplicaSet", OwnerName: "ingress-nginx-controller-7c9f8d6b5",
			Containers: []ContainerInfo{{Name: "controller", Image: "registry.k8s.io/ingress-nginx/controller:v1.12.1@sha256:d2fb", HasSecContext: true, HasReadiness: true, HasLiveness: true, CPULimit: 1, CPURequest: 1}},
		}},
		Deployments: []DeploymentInfo{
			{Name: "solo", Namespace: "shop", Replicas: 1},
			{Name: "api", Namespace: "shop", Replicas: 3, MatchLabels: map[string]string{"app": "api"}},
			{Name: "ingress-nginx-controller", Namespace: "ingress-nginx", Replicas: 2},
		},
		Services:   []ServiceInfo{{Name: "typo", Namespace: "shop", Type: "ClusterIP", Selector: map[string]string{"app": "wbe"}}},
		PVs:        []PVInfo{{Name: "old-pv", Phase: "Released"}},
		ConfigMaps: []ConfigMapRef{{Name: "leftover", Namespace: "shop"}},
		Secrets:    []SecretRef{{Name: "stale", Namespace: "shop", Type: "Opaque"}},
	}
	rules := map[string]bool{}
	for _, check := range AllChecks() {
		for _, f := range check(snap) {
			rules[f.Rule] = true
			if len(f.Params) == 0 {
				t.Errorf("%s %q has no params", f.Rule, f.Message)
			}
			for k, v := range f.Params {
				if !strings.Contains(f.Message, v) {
					t.Errorf("%s param %s=%q isn't in %q", f.Rule, k, v, f.Message)
				}
			}
		}
	}
	for _, r := range []string{"POD-005", "POD-006", "POD-007", "RES-001", "RES-002", "SEC-001", "SEC-002", "SEC-003", "SEC-004", "SEC-005", "WRK-001", "WRK-006", "NET-001", "NET-002", "STR-002", "CFG-001", "CFG-002", "CLD-003"} {
		if !rules[r] {
			t.Errorf("the snapshot raised no %s", r)
		}
	}
}
