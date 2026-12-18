// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import "testing"

func TestContainsIgnoreCase(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		s      string
		substr string
		want   bool
	}{
		{"exact match", "hello", "hello", true},
		{"case insensitive", "Hello World", "hello", true},
		{"substring", "kubernetes-v1.28+eks", "eks", true},
		{"no match", "kubernetes-v1.28+gke", "eks", false},
		{"empty substr", "anything", "", true},
		{"empty both", "", "", true},
		{"empty s", "", "x", false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			if got := ContainsIgnoreCase(tt.s, tt.substr); got != tt.want {
				t.Errorf("ContainsIgnoreCase(%q, %q) = %v, want %v", tt.s, tt.substr, got, tt.want)
			}
		})
	}
}

func TestSiteOf(t *testing.T) {
	t.Parallel()
	for raw, want := range map[string]string{
		"":                                       "",
		"https://hooks.slack.com/services/T/B/X": "https://hooks.slack.com/…",
		"https://user:pw@alerts.example.com:8443/h": "https://alerts.example.com:8443/…",
		"not a url": "…",
	} {
		if got := SiteOf(raw); got != want {
			t.Errorf("SiteOf(%q) = %q, want %q", raw, got, want)
		}
	}
}
