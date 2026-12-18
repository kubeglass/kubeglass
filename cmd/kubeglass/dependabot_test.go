// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"sigs.k8s.io/yaml"
)

// Dependabot put the Kubernetes modules in go-minor-patch, which comes
// after the kubernetes group, and then proposed k8s.io/streaming 0.38 on
// its own beside the other k8s.io modules at 0.37. Every other Go group
// leaves out the kubernetes group's patterns.
func TestDependabotKeepsTheKubernetesModulesInTheirOwnGroup(t *testing.T) {
	t.Parallel()
	raw, err := os.ReadFile(filepath.Join("..", "..", ".github", "dependabot.yml"))
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		Updates []struct {
			Ecosystem string `json:"package-ecosystem"`
			Groups    map[string]struct {
				Patterns        []string `json:"patterns"`
				ExcludePatterns []string `json:"exclude-patterns"`
			} `json:"groups"`
		} `json:"updates"`
	}
	if err := yaml.Unmarshal(raw, &config); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, u := range config.Updates {
		if u.Ecosystem != "gomod" {
			continue
		}
		found = true
		kubernetes, ok := u.Groups["kubernetes"]
		if !ok || !slices.Contains(kubernetes.Patterns, "k8s.io/*") {
			t.Fatalf("the gomod updates have no kubernetes group for k8s.io/*: %+v", u.Groups)
		}
		for name, g := range u.Groups {
			if name == "kubernetes" {
				continue
			}
			for _, p := range kubernetes.Patterns {
				if !slices.Contains(g.ExcludePatterns, p) {
					t.Errorf("group %s doesn't leave out %s, so Dependabot can put Kubernetes modules in it", name, p)
				}
			}
		}
	}
	if !found {
		t.Fatal("dependabot.yml has no gomod updates")
	}
}
