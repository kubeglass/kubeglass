// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// buildMinimalShellEnv

func TestBuildMinimalShellEnv_BashNoZDOTDIR(t *testing.T) {
	t.Parallel()
	env := buildMinimalShellEnv("/bin/bash", "/tmp/kginit")
	for _, e := range env {
		if strings.HasPrefix(e, "ZDOTDIR=") && strings.Contains(e, "kginit") {
			t.Error("ZDOTDIR should not point to kginit for bash")
		}
	}
}

func TestBuildMinimalShellEnv_ShWithENV(t *testing.T) {
	t.Parallel()
	env := buildMinimalShellEnv("/bin/sh", "/tmp/kginit")
	foundENV := false
	for _, e := range env {
		if strings.HasPrefix(e, "ENV=") {
			foundENV = true
			if !strings.Contains(e, "shell-init.sh") {
				t.Errorf("ENV = %q, expected to contain shell-init.sh", e)
			}
		}
	}
	if !foundENV {
		t.Error("expected ENV to be set for sh with initDir")
	}
}

func TestBuildMinimalShellEnv_NoInitDir(t *testing.T) {
	t.Parallel()
	env := buildMinimalShellEnv("/bin/zsh", "")
	for _, e := range env {
		if strings.HasPrefix(e, "ZDOTDIR=") && strings.Contains(e, "kginit") {
			t.Error("ZDOTDIR should not reference kginit when initDir is empty")
		}
	}
}

func TestBuildMinimalShellEnv_IncludesSHELL(t *testing.T) {
	t.Parallel()
	env := buildMinimalShellEnv("/usr/local/bin/fish", "")
	found := false
	for _, e := range env {
		if e == "SHELL=/usr/local/bin/fish" {
			found = true
		}
	}
	if !found {
		t.Error("SHELL not set to fish")
	}
}

// WatchEvent / WatchConfig structs

func TestWatchEvent_FieldValues(t *testing.T) {
	t.Parallel()
	evt := WatchEvent{
		EventType:       "MODIFIED",
		Resource:        "deployments",
		Group:           "apps",
		Version:         "v1",
		Namespace:       "production",
		Name:            "web-frontend",
		ResourceVersion: "12345",
	}
	if evt.Group != "apps" {
		t.Error("Group mismatch")
	}
	if evt.ResourceVersion != "12345" {
		t.Error("ResourceVersion mismatch")
	}
}

// isStaleVersion

func TestIsGoneError_Nil(t *testing.T) {
	t.Parallel()
	if isStaleVersion(nil) {
		t.Error("nil should not be a gone error")
	}
}

// The init scripts go under the user's home; the test gives it one of its
// own, so it writes nothing into the home of whoever runs it.
func TestEnsureShellInit_WritesFiles(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)

	dir := ensureShellInit()
	if want := filepath.Join(home, ".config", "kubeglass"); dir != want {
		t.Fatalf("ensureShellInit() = %q, want %q", dir, want)
	}
	initPath := filepath.Join(dir, "shell-init.sh")
	if _, err := os.Stat(initPath); err != nil {
		t.Errorf("shell-init.sh not found: %v", err)
	}
	zshRC := filepath.Join(dir, "zsh", ".zshrc")
	if _, err := os.Stat(zshRC); err != nil {
		t.Errorf("zsh/.zshrc not found: %v", err)
	}
	bashRC := filepath.Join(dir, "bashrc")
	if _, err := os.Stat(bashRC); err != nil {
		t.Errorf("bashrc not found: %v", err)
	}
}
