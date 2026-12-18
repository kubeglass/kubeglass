// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"strings"
	"testing"

	"github.com/kubeglass/kubeglass/internal/config"
)

// The shell on this computer runs commands as the person who started
// KubeGlass, so it stays off when other computers can reach KubeGlass
// without signing in, and says why.
func TestLocalShellAllowed_RefusesWhenOthersCanReachIt(t *testing.T) {
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	tests := []struct {
		name, bind string
		want       bool
	}{
		{"on this computer only", "", true},
		{"localhost", "localhost", true},
		{"IPv6 loopback", "::1", true},
		{"every interface", "0.0.0.0", false},
		{"a LAN address", "192.168.1.5", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			s := &Server{config: &config.AppConfig{AuthMode: "local", EnableLocalShell: true, BindAddress: tt.bind, Port: 8090}}
			if got := s.localShellAllowed(); got != tt.want {
				t.Errorf("bind_address %q: localShellAllowed() = %v, want %v", tt.bind, got, tt.want)
			}
			if !tt.want && (s.localShellOff != localShellOffExposed || s.localShellWhy == "") {
				t.Errorf("bind_address %q: off %q, why %q; want %q and a reason", tt.bind, s.localShellOff, s.localShellWhy, localShellOffExposed)
			}
		})
	}
}

// On Windows there is no shell to start yet (no ConPTY), so it stays off
// and says so instead of offering one that fails.
func TestLocalShellAllowed_NotOnWindows(t *testing.T) {
	prev := goos
	goos = "windows"
	t.Cleanup(func() { goos = prev })
	s := &Server{config: &config.AppConfig{AuthMode: "local", EnableLocalShell: true, Port: 8090}}
	if s.localShellAllowed() || s.localShellOff != localShellOffWindows || !strings.Contains(s.localShellWhy, "Windows") {
		t.Errorf("on Windows: off %q, why %q; want %q", s.localShellOff, s.localShellWhy, localShellOffWindows)
	}
	// The terminal says "Shell on this computer: off, because <why>."
	if strings.Contains(strings.ToLower(s.localShellWhy), "shell on this computer") {
		t.Errorf("why %q names the shell again after \"Shell on this computer: off, because\"", s.localShellWhy)
	}
}
