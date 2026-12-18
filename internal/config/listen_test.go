// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package config

import (
	"strings"
	"testing"
)

func TestListenAddr(t *testing.T) {
	tests := []struct {
		name, authMode, bind, k8sHost, want string
		exposed                             bool
	}{
		{"local mode on a laptop stays on this machine", "local", "", "", "127.0.0.1:8090", false},
		{"local mode in a pod listens everywhere", "local", "", "10.0.0.1", ":8090", true},
		{"explicit bind wins", "local", "0.0.0.0", "", "0.0.0.0:8090", true},
		{"explicit localhost", "local", "localhost", "", "localhost:8090", false},
		{"login modes listen everywhere", "oidc", "", "", ":8090", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("KUBERNETES_SERVICE_HOST", tt.k8sHost)
			c := &AppConfig{AuthMode: tt.authMode, BindAddress: tt.bind, Port: 8090}
			if got := c.ListenAddr(); got != tt.want {
				t.Errorf("ListenAddr() = %q, want %q", got, tt.want)
			}
			if got := c.exposesUnauthenticatedAccess(); got != tt.exposed {
				t.Errorf("exposesUnauthenticatedAccess() = %v, want %v", got, tt.exposed)
			}
		})
	}
}

func TestValidate_WarnsWhenLocalModeIsExposed(t *testing.T) {
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv(EnvInContainer, "")
	cfg := validConfig()
	cfg.AuthMode = "local"
	cfg.BindAddress = "0.0.0.0"
	warnings, _ := cfg.Validate()
	if !strings.Contains(strings.Join(warnings, "\n"), "anyone who can reach it") {
		t.Errorf("warnings = %v, want an exposure warning", warnings)
	}
}

// In the container image KubeGlass has to listen on all of the
// container's interfaces, so the advice is about how the port is
// published, not bind_address, which would cut -p off.
func TestValidate_ExposureAdviceInAContainer(t *testing.T) {
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv(EnvInContainer, "1")
	cfg := validConfig()
	cfg.AuthMode = "local"
	cfg.BindAddress = "0.0.0.0"
	cfg.Port = 9000
	warnings, _ := cfg.Validate()
	all := strings.Join(warnings, "\n")
	if !strings.Contains(all, "-p 127.0.0.1:9000:9000") {
		t.Errorf("warnings = %v, want the advice to publish the port with -p 127.0.0.1:9000:9000", warnings)
	}
	if strings.Contains(all, "bind_address to 127.0.0.1") {
		t.Errorf("warnings = %v: setting bind_address to 127.0.0.1 in a container stops -p from reaching KubeGlass", warnings)
	}
}

func TestIsAdmin(t *testing.T) {
	t.Parallel()
	local := &AppConfig{AuthMode: "local"}
	if !local.IsAdmin("anyone", nil) {
		t.Error("the single local user should be an admin")
	}

	oidc := &AppConfig{AuthMode: "oidc", AdminUsers: "alice@example.com, bob@example.com", AdminGroups: "platform"}
	tests := []struct {
		user   string
		groups []string
		want   bool
	}{
		{"alice@example.com", nil, true},
		{"bob@example.com", []string{"dev"}, true},
		{"carol@example.com", []string{"dev", "platform"}, true},
		{"carol@example.com", []string{"dev"}, false},
		{"", nil, false},
	}
	for _, tt := range tests {
		if got := oidc.IsAdmin(tt.user, tt.groups); got != tt.want {
			t.Errorf("IsAdmin(%q, %v) = %v, want %v", tt.user, tt.groups, got, tt.want)
		}
	}
	if (&AppConfig{AuthMode: "oidc"}).IsAdmin("alice", []string{"system:masters"}) {
		t.Error("with no admins configured, nobody should be an admin in a login mode")
	}
}
