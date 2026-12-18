// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// ParseUIConfigurable tests

func TestParseUIConfigurable(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		raw  string
		want int // expected number of keys
	}{
		{"empty string", "", 0},
		{"single key", "log_level", 1},
		{"multiple keys", "log_level,rate_limit,demo_mode", 3},
		{"with whitespace", " log_level , rate_limit , demo_mode ", 3},
		{"trailing comma", "log_level,", 1},
		{"empty entries", "log_level,,rate_limit", 2},
		{"only commas", ",,", 0},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := ParseUIConfigurable(tt.raw)
			if tt.want == 0 {
				if len(got) != 0 {
					t.Errorf("ParseUIConfigurable(%q) returned %d keys, want nil or empty", tt.raw, len(got))
				}
				return
			}
			if len(got) != tt.want {
				t.Errorf("ParseUIConfigurable(%q) returned %d keys, want %d", tt.raw, len(got), tt.want)
			}
		})
	}
}

func TestParseUIConfigurable_KeyPresence(t *testing.T) {
	t.Parallel()

	result := ParseUIConfigurable("log_level,demo_mode")
	if !result["log_level"] {
		t.Error("expected log_level to be present")
	}
	if !result["demo_mode"] {
		t.Error("expected demo_mode to be present")
	}
	if result["rate_limit"] {
		t.Error("expected rate_limit to be absent")
	}
}

// DetectEnvKeys tests

func TestDetectEnvKeys_EmptyEnv(t *testing.T) {
	// Don't use t.Parallel() - we're checking env vars.
	result := DetectEnvKeys()
	// At minimum, no KUBEGLASS_* vars should be set in test environment.
	// We can't assert exact count since CI might set some, but the function
	// should return a non-nil map.
	if result == nil {
		t.Error("DetectEnvKeys() should return non-nil map")
	}
}

func TestDetectEnvKeys_WithEnvVarsSet(t *testing.T) {
	// Don't use t.Parallel() - we're modifying env vars.
	t.Setenv("KUBEGLASS_LOG_LEVEL", "debug")
	t.Setenv("KUBEGLASS_ALERT_SLACK_ENABLED", "true")
	t.Setenv("KUBEGLASS_RATE_LIMIT", "5") // not a runtime setting

	result := DetectEnvKeys()
	if !result["log_level"] || !result["alert_slack_enabled"] {
		t.Errorf("DetectEnvKeys() = %v, want log_level and alert_slack_enabled", result)
	}
	if result["rate_limit"] {
		t.Error("rate_limit is not a runtime setting and should not be reported")
	}
}

// Validate - additional branches

func TestValidate_PrometheusURLInvalidScheme(t *testing.T) {
	t.Parallel()
	cfg := validConfig()
	cfg.PrometheusURL = "ftp://prometheus:9090"
	_, err := cfg.Validate()
	if err == nil {
		t.Error("expected validation error for non-HTTP Prometheus URL")
	}
}

func TestValidate_KubernetesBurstAndQPS(t *testing.T) {
	t.Parallel()
	cfg := validConfig()
	cfg.KubeQPS = 0
	cfg.KubeBurst = 0
	// Zero QPS/Burst should fail validation (positive required).
	_, err := cfg.Validate()
	if err == nil {
		t.Error("expected validation error for zero KubeQPS/KubeBurst")
	}
}

func TestValidate_ListAllTimeoutBounds(t *testing.T) {
	t.Parallel()
	cfg := validConfig()
	cfg.ListAllTimeout = 0
	_, err := cfg.Validate()
	if err == nil {
		t.Error("expected validation error for zero ListAllTimeout")
	}
}

func TestLoadConfig_SessionMaxAgeFromEnv(t *testing.T) {
	t.Setenv("KUBEGLASS_SESSION_MAX_AGE", "90m")
	cfg, _, err := LoadConfig()
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.SessionMaxAge != 90*time.Minute {
		t.Errorf("SessionMaxAge = %v, want 1h30m", cfg.SessionMaxAge)
	}
}

func TestLoadConfig_SessionMaxAgeDefault(t *testing.T) {
	cfg, _, err := LoadConfig()
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.SessionMaxAge != 4*time.Hour {
		t.Errorf("SessionMaxAge = %v, want 4h", cfg.SessionMaxAge)
	}
}

// A port kubeglass.yaml sets was chosen, so KubeGlass doesn't move off it
// when it is busy; the default port isn't.
func TestLoadConfig_PortFromTheConfigFileWasChosen(t *testing.T) {
	t.Setenv("KUBEGLASS_PORT", "")
	file := filepath.Join(t.TempDir(), "kubeglass.yaml")
	t.Setenv(EnvConfigFile, file)

	if err := os.WriteFile(file, []byte("log_level: debug\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, _, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 8090 || cfg.PortInConfigFile {
		t.Errorf("without a port in the file: port %d, chosen %v", cfg.Port, cfg.PortInConfigFile)
	}

	if err := os.WriteFile(file, []byte("port: 9000\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, _, err = LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 9000 || !cfg.PortInConfigFile {
		t.Errorf("with port: 9000 in the file: port %d, chosen %v", cfg.Port, cfg.PortInConfigFile)
	}
}

// configHome gives LoadConfig a home and working directory of their own,
// with no config file named, and returns the home.
func configHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv(EnvConfigFile, "")
	t.Setenv("KUBEGLASS_PORT", "")
	t.Chdir(t.TempDir())
	return home
}

// A kubeglass.yaml in the working directory, as a cloned repository can
// have, isn't read: it could open KubeGlass to the network, allow another
// site's requests or turn the local shell on. Named with --config
// (KUBEGLASS_CONFIG) it is, and the file read is recorded.
func TestLoadConfig_IgnoresTheWorkingDirectory(t *testing.T) {
	configHome(t)
	if err := os.WriteFile("kubeglass.yaml", []byte("port: 9999\nbind_address: 0.0.0.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, _, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 8090 || cfg.BindAddress != "" || cfg.ConfigFile != "" {
		t.Errorf("kubeglass.yaml in the working directory was read: port %d, bind_address %q, file %q", cfg.Port, cfg.BindAddress, cfg.ConfigFile)
	}

	abs, err := filepath.Abs("kubeglass.yaml")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(EnvConfigFile, "./kubeglass.yaml")
	cfg, _, err = LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 9999 || cfg.ConfigFile != abs {
		t.Errorf("named with %s: port %d, file %q; want 9999 from %s", EnvConfigFile, cfg.Port, cfg.ConfigFile, abs)
	}
}

// KubeGlass doesn't read a kubeglass.yaml in the working directory: a
// warning names it, with how to use it, so settings split between
// the environment and that file don't lose half without a word. In the
// container image KubeGlass refuses to start then: an ignored auth_mode
// there means no sign-in on every interface.
func TestLoadConfig_SaysTheWorkingDirectoryFileIsntRead(t *testing.T) {
	configHome(t)
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv(EnvInContainer, "")
	if err := os.WriteFile("kubeglass.yaml", []byte("port: 9104\nread_only: true\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	abs, err := filepath.Abs("kubeglass.yaml")
	if err != nil {
		t.Fatal(err)
	}
	_, warnings, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	// It says the file isn't read, and how to read a file that is the
	// user's own, without inviting them to apply a cloned repository's.
	all := strings.Join(warnings, "\n")
	if want := abs + " isn't read: KubeGlass reads no config from the working directory. If the file is yours, start with --config ./kubeglass.yaml."; all != want {
		t.Errorf("warnings = %q, want %q", warnings, want)
	}

	// In the container the health check (/kubeglass --healthcheck) runs
	// without the server's arguments, so the advice is the variable, which
	// it sees too.
	t.Setenv(EnvInContainer, "1")
	if _, _, err := LoadConfig(); err == nil || !strings.Contains(err.Error(), "-e KUBEGLASS_CONFIG="+abs) || !strings.Contains(err.Error(), "health check") {
		t.Errorf("in a container: err = %v, want a refusal that says to set -e KUBEGLASS_CONFIG=%s", err, abs)
	}
	// In a pod too: local mode listens on every interface there, behind
	// the pod's Service.
	// The advice there is the pod's own: the container's env (the chart's
	// extraEnv), not docker run's -e, and its probes, not the image's
	// health check.
	t.Setenv("KUBERNETES_SERVICE_HOST", "10.0.0.1")
	if _, _, err := LoadConfig(); err == nil || !strings.Contains(err.Error(), "set KUBEGLASS_CONFIG="+abs+" in the container's environment (the chart's extraEnv)") || strings.Contains(err.Error(), "-e ") {
		t.Errorf("in a pod: err = %v, want a refusal that says to set KUBEGLASS_CONFIG in the container's environment", err)
	}

	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv(EnvInContainer, "")
	t.Setenv(EnvConfigFile, "./kubeglass.yaml")
	if _, warnings, err := LoadConfig(); err != nil || strings.Contains(strings.Join(warnings, "\n"), "isn't read") {
		t.Errorf("named with --config: %v, %q", err, warnings)
	}
}

// ~/.kubeglass/kubeglass.yaml is still read without being named, also
// from that folder, without a warning about the working directory.
func TestLoadConfig_HomeFileFromItsOwnFolder(t *testing.T) {
	home := configHome(t)
	dir := filepath.Join(home, ".kubeglass")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "kubeglass.yaml"), []byte("port: 9103\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	cfg, warnings, err := LoadConfig()
	if err != nil || cfg.Port != 9103 || strings.Contains(strings.Join(warnings, "\n"), "isn't read") {
		t.Errorf("port %d, %v, warnings %q", cfg.Port, err, warnings)
	}
}

// ~/.kubeglass/kubeglass.yaml is still read without being named.
func TestLoadConfig_ReadsTheHomeDirectory(t *testing.T) {
	home := configHome(t)
	file := filepath.Join(home, ".kubeglass", "kubeglass.yaml")
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("port: 9998\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, _, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 9998 || cfg.ConfigFile != file {
		t.Errorf("port %d, file %q; want 9998 from %s", cfg.Port, cfg.ConfigFile, file)
	}
}

// The user's ~/.kubeglass/kubeglass.yaml wins over the system's in
// /etc/kubeglass, as the docs and --help say.
func TestLoadConfig_UsersFileBeforeTheSystems(t *testing.T) {
	home := configHome(t)
	system := t.TempDir()
	prev := systemConfigDir
	systemConfigDir = system
	t.Cleanup(func() { systemConfigDir = prev })
	user := filepath.Join(home, ".kubeglass", "kubeglass.yaml")
	if err := os.MkdirAll(filepath.Dir(user), 0o700); err != nil {
		t.Fatal(err)
	}
	for path, port := range map[string]string{user: "9101", filepath.Join(system, "kubeglass.yaml"): "9102"} {
		if err := os.WriteFile(path, []byte("port: "+port+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	cfg, warnings, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 9101 || cfg.ConfigFile != user {
		t.Errorf("port %d from %q; want 9101 from %s", cfg.Port, cfg.ConfigFile, user)
	}
	// Both files exist: the warning says once that the system's isn't read.
	systemFile := filepath.Join(system, "kubeglass.yaml")
	if want := systemFile + " isn't read: " + user + " is, which comes first."; strings.Join(warnings, "\n") != want {
		t.Errorf("warnings = %q, want %q", warnings, want)
	}
}

// A file named with --config that isn't there stops KubeGlass: it would
// otherwise start with settings the person didn't mean.
func TestLoadConfig_NamedFileMissing(t *testing.T) {
	configHome(t)
	t.Setenv(EnvConfigFile, filepath.Join(t.TempDir(), "nope.yaml"))
	if _, _, err := LoadConfig(); err == nil {
		t.Error("LoadConfig with a missing named file: no error")
	}
}

// The node shell namespace is checked at start, so a bad one doesn't wait
// for the first node shell to fail.
func TestValidate_NodeShellNamespace(t *testing.T) {
	t.Parallel()
	for ns, ok := range map[string]bool{"": true, "kg-home-ops": true, "Not_A_Namespace": false, "a.b": false} {
		c := validConfig()
		c.NodeShellNamespace = ns
		_, err := c.Validate()
		if (err == nil) != ok {
			t.Errorf("%q: %v", ns, err)
		}
		if ok && c.NodeShellNamespace == "" {
			t.Errorf("%q: left empty", ns)
		}
	}
}
