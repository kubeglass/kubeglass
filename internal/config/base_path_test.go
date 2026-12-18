// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package config

import (
	"strings"
	"testing"
)

func TestNormalizeBasePath(t *testing.T) {
	t.Parallel()
	tests := []struct {
		in, want string
		wantErr  bool
	}{
		{in: "", want: ""},
		{in: "/", want: ""},
		{in: "  ", want: ""},
		{in: "/kubeglass", want: "/kubeglass"},
		{in: "/kubeglass/", want: "/kubeglass"},
		{in: " /kubeglass/ ", want: "/kubeglass"},
		{in: "/tools/kubeglass", want: "/tools/kubeglass"},
		{in: "/kube-glass_2.v~1", want: "/kube-glass_2.v~1"},
		{in: "kubeglass", wantErr: true},
		{in: "//kubeglass", wantErr: true},
		{in: "/kubeglass//", wantErr: true},
		{in: "/tools//kubeglass", wantErr: true},
		{in: "/./kubeglass", wantErr: true},
		{in: "/tools/..", wantErr: true},
		{in: "/kubeglass?x=1", wantErr: true},
		{in: "/kubeglass#top", wantErr: true},
		{in: "/kube glass", wantErr: true},
		{in: "/kube%20glass", wantErr: true},
		{in: `/kube\glass`, wantErr: true},
		{in: "https://tools.example.com/kubeglass", wantErr: true},
		{in: "/kubeglass\"><script>", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.in, func(t *testing.T) {
			t.Parallel()
			got, err := NormalizeBasePath(tt.in)
			if tt.wantErr {
				if err == nil {
					t.Fatalf("NormalizeBasePath(%q) = %q, want an error", tt.in, got)
				}
				return
			}
			if err != nil || got != tt.want {
				t.Fatalf("NormalizeBasePath(%q) = %q, %v, want %q", tt.in, got, err, tt.want)
			}
		})
	}
}

func TestValidate_NormalizesBasePath(t *testing.T) {
	t.Parallel()
	cfg := validConfig()
	cfg.BasePath = "/kubeglass/"
	if _, err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	if cfg.BasePath != "/kubeglass" {
		t.Errorf("BasePath = %q, want /kubeglass", cfg.BasePath)
	}

	cfg.BasePath = "kubeglass"
	if _, err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "base_path") {
		t.Errorf("err = %v, want one about base_path", err)
	}
}

func TestValidate_RedirectURLUnderTheBasePath(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name, url string
		wantErr   string
	}{
		{name: "under the base path", url: "https://tools.example.com/kubeglass/auth/callback"},
		{name: "at the root", url: "https://tools.example.com/auth/callback", wantErr: "/kubeglass/auth/callback"},
		{name: "under another path", url: "https://tools.example.com/other/auth/callback", wantErr: "/kubeglass/auth/callback"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			cfg := validConfig()
			cfg.BasePath = "/kubeglass/"
			cfg.AuthMode = "oidc"
			cfg.OIDCIssuerURL = "https://issuer.example.com"
			cfg.OIDCClientID = "kubeglass"
			cfg.OIDCRedirectURL = tt.url
			_, err := cfg.Validate()
			if tt.wantErr == "" {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
				t.Fatalf("err = %v, want one mentioning %q", err, tt.wantErr)
			}
		})
	}
}

func TestLoadConfig_BasePathFromTheEnvironment(t *testing.T) {
	t.Setenv("KUBEGLASS_BASE_PATH", "/kubeglass/")
	cfg, _, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.BasePath != "/kubeglass" {
		t.Errorf("BasePath = %q, want /kubeglass", cfg.BasePath)
	}

	t.Setenv("KUBEGLASS_BASE_PATH", "../kubeglass")
	if _, _, err := LoadConfig(); err == nil || !strings.Contains(err.Error(), "base_path") {
		t.Errorf("err = %v, want one about base_path", err)
	}
}

func TestCookieSuffix(t *testing.T) {
	t.Parallel()
	if got := CookieSuffix(""); got != "" {
		t.Errorf("CookieSuffix at the root = %q, want none", got)
	}
	seen := map[string]string{}
	for _, base := range []string{"/kubeglass", "/kubeglass/staging", "/tools/kubeglass"} {
		got := CookieSuffix(base)
		if len(got) != 9 || got[0] != '-' || got != CookieSuffix(base) {
			t.Errorf("CookieSuffix(%q) = %q, want - and 8 stable hex digits", base, got)
		}
		if other, ok := seen[got]; ok {
			t.Errorf("%s and %s share the suffix %s", base, other, got)
		}
		seen[got] = base
	}
}
