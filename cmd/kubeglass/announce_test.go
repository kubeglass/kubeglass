// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"bytes"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kubeglass/kubeglass/internal/config"
)

// quietAnnouncer is an announcer for the terminal, writing to a buffer,
// with a home and data directory of its own for the url files.
func quietAnnouncer(t *testing.T, cfg *config.AppConfig, warnings []string) (*announcer, *bytes.Buffer) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	cfg.DataDir = filepath.Join(home, "data")
	if cfg.Port == 0 {
		cfg.Port = 8090
	}
	var out bytes.Buffer
	a := newAnnouncer(cfg, runOptions{quiet: true}, "", warnings)
	a.out = &out
	t.Cleanup(a.stopped)
	return a, &out
}

// The summary at the terminal says in plain words what the configuration
// changes about who can reach KubeGlass and what it may do: the config
// file it read, that other computers can reach it, the shell on this
// computer, read-only, other sites allowed to call it, and the
// configuration's warnings.
func TestAnnounce_SaysWhatTheConfigurationChanges(t *testing.T) {
	cfg := &config.AppConfig{
		AuthMode:           "local",
		BindAddress:        "0.0.0.0",
		Port:               8128,
		ConfigFile:         "/work/repo/kubeglass.yaml",
		EnableLocalShell:   true,
		ReadOnly:           true,
		CORSAllowedOrigins: "https://evil.example.com",
	}
	a, out := quietAnnouncer(t, cfg, []string{"auth_mode is \"local\" (no login) and KubeGlass listens on 0.0.0.0:8128"})
	a.ready(nil, false, "KubeGlass is read-only")
	got := out.String()
	for _, want := range []string{
		"Config file: /work/repo/kubeglass.yaml",
		"Other computers can reach it: it listens on every network this computer is on (port 8128), with no sign-in.",
		"Shell on this computer: off, because KubeGlass is read-only.",
		"Read-only: changes, shells and port forwards are refused.",
		"Other sites allowed to call it from your browser (cors_allowed_origins): https://evil.example.com",
		"Warning: auth_mode is \"local\" (no login) and KubeGlass listens on 0.0.0.0:8128",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("summary without %q:\n%s", want, got)
		}
	}
	// What the shell's line explains comes first.
	if strings.Index(got, "Other computers") > strings.Index(got, "Shell on this computer") {
		t.Errorf("the shell's line comes before where KubeGlass listens:\n%s", got)
	}
}

// With the defaults it says none of that, and a shell that is on says so.
func TestAnnounce_DefaultsSayNothingMore(t *testing.T) {
	a, out := quietAnnouncer(t, &config.AppConfig{AuthMode: "local", EnableLocalShell: true}, nil)
	a.ready(nil, true, "")
	got := out.String()
	for _, unwanted := range []string{"Config file", "Other computers", "Read-only", "Other sites", "Warning"} {
		if strings.Contains(got, unwanted) {
			t.Errorf("summary with %q:\n%s", unwanted, got)
		}
	}
	if !strings.Contains(got, "Shell on this computer: on. The dock can run commands here as you.") {
		t.Errorf("summary without the shell that is on:\n%s", got)
	}
}

// A login mode that listens beyond this computer says people sign in.
func TestAnnounce_OtherComputersSignIn(t *testing.T) {
	a, out := quietAnnouncer(t, &config.AppConfig{AuthMode: "oidc", BindAddress: "192.168.1.5", Port: 8090}, nil)
	a.demo()
	if want := "Other computers can reach it: it listens on 192.168.1.5:8090, and people sign in (auth_mode oidc)."; !strings.Contains(out.String(), want) {
		t.Errorf("summary without %q:\n%s", want, out.String())
	}
}
