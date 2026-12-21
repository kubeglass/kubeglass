// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package config

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

// validConfig returns an AppConfig that passes all validation checks.
func validConfig() *AppConfig {
	return &AppConfig{
		Environment:          "development",
		Port:                 8090,
		LogLevel:             "info",
		AuthMode:             "local",
		KubeQPS:              100,
		KubeBurst:            200,
		ListAllTimeout:       15 * time.Second,
		RateLimit:            100,
		RateBurst:            200,
		AuthCacheTTL:         1 * time.Minute,
		AuthCacheMax:         10_000,
		MaxRequestBodySize:   1 << 20,
		MaxDynamicBodySize:   5 << 20,
		DataDir:              "/tmp/kubeglass-test-data",
		DriftResultRetention: 30 * 24 * time.Hour,
		DriftPruneInterval:   1 * time.Hour,
	}
}

// Validate tests

func TestValidate_ValidDefaultConfig(t *testing.T) {
	t.Parallel()
	cfg := validConfig()
	if _, err := cfg.Validate(); err != nil {
		t.Fatalf("unexpected validation error: %v", err)
	}
}

func TestValidate_PortBoundaries(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name    string
		port    int
		wantErr bool
	}{
		{name: "port 0 is invalid", port: 0, wantErr: true},
		{name: "negative port is invalid", port: -1, wantErr: true},
		{name: "port above 65535 is invalid", port: 70000, wantErr: true},
		{name: "port 1 is valid", port: 1, wantErr: false},
		{name: "port 65535 is valid", port: 65535, wantErr: false},
		{name: "port 8090 is valid", port: 8090, wantErr: false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			cfg := validConfig()
			cfg.Port = tt.port
			_, err := cfg.Validate()
			if tt.wantErr && err == nil {
				t.Error("expected validation error, got nil")
			}
			if !tt.wantErr && err != nil {
				t.Errorf("unexpected validation error: %v", err)
			}
		})
	}
}

func TestValidate_AuthModes(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name    string
		mode    string
		wantErr bool
	}{
		{name: "local is valid", mode: "local", wantErr: false},
		{name: "oidc is valid", mode: "oidc", wantErr: false},
		{name: "impersonation is valid", mode: "impersonation", wantErr: false},
		{name: "token is valid", mode: "token", wantErr: false},
		{name: "invalid is rejected", mode: "invalid", wantErr: true},
		{name: "empty is rejected", mode: "", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			cfg := validConfig()
			cfg.AuthMode = tt.mode
			// OIDC mode needs its issuer, client and redirect URI.
			if tt.mode == "oidc" {
				cfg.OIDCIssuerURL = "https://issuer.example.com"
				cfg.OIDCAudience = "test-audience"
				cfg.OIDCRedirectURL = "https://kubeglass.example.com/auth/callback"
			}
			_, err := cfg.Validate()
			if tt.wantErr && err == nil {
				t.Error("expected validation error, got nil")
			}
			if !tt.wantErr && err != nil {
				t.Errorf("unexpected validation error: %v", err)
			}
		})
	}
}

func TestValidate_LogLevels(t *testing.T) {
	t.Parallel()
	valid := []string{"trace", "debug", "info", "warn", "warning", "error", "fatal", "panic"}
	for _, level := range valid {
		t.Run("valid_"+level, func(t *testing.T) {
			t.Parallel()
			cfg := validConfig()
			cfg.LogLevel = level
			if _, err := cfg.Validate(); err != nil {
				t.Errorf("unexpected validation error for %q: %v", level, err)
			}
		})
	}

	t.Run("invalid log level is rejected", func(t *testing.T) {
		t.Parallel()
		cfg := validConfig()
		cfg.LogLevel = "verbose"
		if _, err := cfg.Validate(); err == nil {
			t.Error("expected validation error for invalid log level")
		}
	})
}

func TestValidate_OIDCWithIssuerAudienceAndRedirect(t *testing.T) {
	t.Parallel()
	cfg := validConfig()
	cfg.AuthMode = "oidc"
	cfg.OIDCIssuerURL = "https://issuer.example.com"
	cfg.OIDCAudience = "test-audience"
	cfg.OIDCRedirectURL = "https://kubeglass.example.com/auth/callback"
	if _, err := cfg.Validate(); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestValidate_ProductionCORS(t *testing.T) {
	t.Parallel()

	t.Run("production rejects CORS wildcard", func(t *testing.T) {
		t.Parallel()
		cfg := validConfig()
		cfg.Environment = "production"
		cfg.CORSAllowedOrigins = "*"
		if _, err := cfg.Validate(); err == nil {
			t.Fatal("expected error for CORS wildcard in production")
		}
	})

	t.Run("production rejects CORS wildcard in comma-separated list", func(t *testing.T) {
		t.Parallel()
		cfg := validConfig()
		cfg.Environment = "production"
		cfg.CORSAllowedOrigins = "https://example.com, *"
		if _, err := cfg.Validate(); err == nil {
			t.Fatal("expected error for CORS wildcard in comma-separated list")
		}
	})

	t.Run("production with specific CORS origin is valid", func(t *testing.T) {
		t.Parallel()
		cfg := validConfig()
		cfg.Environment = "production"
		cfg.CORSAllowedOrigins = "https://kubeglass.example.com"
		if _, err := cfg.Validate(); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
	})

	// The server never started with one (the CORS middleware refused it),
	// so the config says so, in every environment.
	t.Run("development refuses a CORS wildcard too", func(t *testing.T) {
		t.Parallel()
		cfg := validConfig()
		cfg.CORSAllowedOrigins = "*"
		if _, err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "cors_allowed_origins") {
			t.Fatalf("err = %v, want cors_allowed_origins refused", err)
		}
	})
}

// cors_allowed_origins is read once, for the CORS middleware, WebSockets
// and sign-in alike, and an entry that isn't an origin is a warning.
func TestCORSOrigins(t *testing.T) {
	t.Parallel()
	cfg := validConfig()
	cfg.CORSAllowedOrigins = " https://a.example.com ,, http://localhost:3000 , dashboard.example.com, https://b.example.com/app "
	if got := strings.Join(cfg.CORSOrigins(), " "); got != "https://a.example.com http://localhost:3000 dashboard.example.com https://b.example.com/app" {
		t.Fatalf("CORSOrigins = %q", got)
	}
	warnings, err := cfg.Validate()
	if err != nil {
		t.Fatal(err)
	}
	var cors []string
	for _, w := range warnings {
		if strings.Contains(w, "cors_allowed_origins") {
			cors = append(cors, w)
		}
	}
	if len(cors) != 2 || !strings.Contains(cors[0], "dashboard.example.com") || !strings.Contains(cors[1], "must not have a path") {
		t.Errorf("warnings %q, want the entry without a scheme and the one with a path", cors)
	}
	if empty := (&AppConfig{}).CORSOrigins(); len(empty) != 0 {
		t.Errorf("unset: %v", empty)
	}
}

func TestValidate_TLS(t *testing.T) {
	t.Parallel()

	t.Run("TLS enabled without cert", func(t *testing.T) {
		t.Parallel()
		cfg := validConfig()
		cfg.TLSEnabled = true
		cfg.TLSKey = "/some/path"
		_, err := cfg.Validate()
		if err == nil {
			t.Fatal("expected error for TLS enabled without cert")
		}
		if !strings.Contains(err.Error(), "tls_cert") {
			t.Errorf("error should mention tls_cert: %v", err)
		}
	})

	t.Run("TLS enabled without key", func(t *testing.T) {
		t.Parallel()
		cfg := validConfig()
		cfg.TLSEnabled = true
		cfg.TLSCert = "/some/path"
		_, err := cfg.Validate()
		if err == nil {
			t.Fatal("expected error for TLS enabled without key")
		}
		if !strings.Contains(err.Error(), "tls_key") {
			t.Errorf("error should mention tls_key: %v", err)
		}
	})
}

func TestValidate_PrometheusURL(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name    string
		url     string
		wantErr bool
	}{
		{name: "empty is valid", url: "", wantErr: false},
		{name: "http scheme is valid", url: "http://prometheus.local:9090", wantErr: false},
		{name: "https scheme is valid", url: "https://prometheus.local:9090", wantErr: false},
		{name: "missing scheme is invalid", url: "prometheus.local:9090", wantErr: true},
		{name: "scheme with no host is invalid", url: "http://", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			cfg := validConfig()
			cfg.PrometheusURL = tt.url
			_, err := cfg.Validate()
			if tt.wantErr && err == nil {
				t.Error("expected validation error, got nil")
			}
			if !tt.wantErr && err != nil {
				t.Errorf("unexpected validation error: %v", err)
			}
		})
	}
}

// validateFileReadable tests

func TestValidateFileReadable(t *testing.T) {
	t.Parallel()

	t.Run("nonexistent file", func(t *testing.T) {
		t.Parallel()
		err := validateFileReadable("/nonexistent/path/to/file")
		if err == nil {
			t.Fatal("expected error for nonexistent file")
		}
	})

	t.Run("directory instead of file", func(t *testing.T) {
		t.Parallel()
		err := validateFileReadable(t.TempDir())
		if err == nil {
			t.Fatal("expected error for directory")
		}
		if !strings.Contains(err.Error(), "directory") {
			t.Errorf("error should mention 'directory': %v", err)
		}
	})

	t.Run("valid file", func(t *testing.T) {
		t.Parallel()
		tmpFile, err := os.CreateTemp("", "test-config-*.txt")
		if err != nil {
			t.Fatalf("failed to create temp file: %v", err)
		}
		tmpFile.Close()
		defer os.Remove(tmpFile.Name())
		if err := validateFileReadable(tmpFile.Name()); err != nil {
			t.Fatalf("unexpected error for readable file: %v", err)
		}
	})
}

// Default values tests

func TestDefaultValues(t *testing.T) {
	// NOT parallel - LoadConfig reads environment variables.

	// Clear all KUBEGLASS_* env vars so LoadConfig returns pure defaults.
	for _, kv := range os.Environ() {
		if key, _, ok := strings.Cut(kv, "="); ok && strings.HasPrefix(key, "KUBEGLASS_") {
			orig := os.Getenv(key)
			os.Unsetenv(key)
			t.Cleanup(func() { os.Setenv(key, orig) })
		}
	}

	cfg, _, err := LoadConfig()
	if err != nil {
		t.Fatalf("LoadConfig() error: %v", err)
	}

	if cfg.Environment != "development" {
		t.Errorf("default Environment = %q, want %q", cfg.Environment, "development")
	}
	if !cfg.UpdateCheck {
		t.Error("default UpdateCheck = false, want true")
	}
	if cfg.Port != 8090 {
		t.Errorf("default Port = %d, want %d", cfg.Port, 8090)
	}
	if !cfg.MetricsEnabled {
		t.Error("default MetricsEnabled should be true")
	}
	if cfg.LogLevel != "info" {
		t.Errorf("default LogLevel = %q, want %q", cfg.LogLevel, "info")
	}
	if cfg.AuthMode != "local" {
		t.Errorf("default AuthMode = %q, want %q", cfg.AuthMode, "local")
	}
	if cfg.TLSEnabled {
		t.Error("default TLSEnabled should be false")
	}
	if cfg.KubeQPS != 100 {
		t.Errorf("default KubeQPS = %g, want 100", cfg.KubeQPS)
	}
	if cfg.KubeBurst != 200 {
		t.Errorf("default KubeBurst = %d, want 200", cfg.KubeBurst)
	}
}

// Environment variable parsing tests

func TestEnvironmentVariableReading(t *testing.T) {
	// NOT parallel - modifies environment variables.
	tests := []struct {
		name    string
		envVars map[string]string
		check   func(t *testing.T, cfg *AppConfig)
	}{
		{
			name:    "KUBEGLASS_PORT overrides default",
			envVars: map[string]string{"KUBEGLASS_PORT": "9090"},
			check: func(t *testing.T, cfg *AppConfig) {
				t.Helper()
				if cfg.Port != 9090 {
					t.Errorf("Port = %d, want 9090", cfg.Port)
				}
			},
		},
		{
			name:    "KUBEGLASS_LOG_LEVEL overrides default",
			envVars: map[string]string{"KUBEGLASS_LOG_LEVEL": "debug"},
			check: func(t *testing.T, cfg *AppConfig) {
				t.Helper()
				if cfg.LogLevel != "debug" {
					t.Errorf("LogLevel = %q, want %q", cfg.LogLevel, "debug")
				}
			},
		},
		{
			name: "KUBEGLASS_ENV sets environment",
			envVars: map[string]string{
				"KUBEGLASS_ENV": "production",
			},
			check: func(t *testing.T, cfg *AppConfig) {
				t.Helper()
				if cfg.Environment != "production" {
					t.Errorf("Environment = %q, want %q", cfg.Environment, "production")
				}
			},
		},
		{
			name: "KUBEGLASS_AUTH_MODE overrides default",
			envVars: map[string]string{
				"KUBEGLASS_AUTH_MODE":          "oidc",
				"KUBEGLASS_OIDC_ISSUER_URL":    "https://issuer.example.com",
				"KUBEGLASS_OIDC_AUDIENCE":      "test-audience",
				"KUBEGLASS_OIDC_REDIRECT_URL":  "https://kubeglass.example.com/auth/callback",
				"KUBEGLASS_OIDC_CLIENT_SECRET": "from-a-secret",
				"KUBEGLASS_OIDC_GROUPS_PREFIX": "oidc:",
			},
			check: func(t *testing.T, cfg *AppConfig) {
				t.Helper()
				if cfg.AuthMode != "oidc" {
					t.Errorf("AuthMode = %q, want %q", cfg.AuthMode, "oidc")
				}
				if cfg.OIDCRedirectURL != "https://kubeglass.example.com/auth/callback" || cfg.OIDCClientSecret != "from-a-secret" || cfg.OIDCGroupsPrefix != "oidc:" {
					t.Errorf("OIDC settings not read from the environment: %+v", cfg.Redacted())
				}
				if cfg.OIDCScopes != "openid profile email" || cfg.SessionLifetime != 24*time.Hour {
					t.Errorf("defaults: scopes %q, lifetime %s", cfg.OIDCScopes, cfg.SessionLifetime)
				}
			},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			// Set env vars using t.Setenv for automatic cleanup and race safety.
			for k, v := range tt.envVars {
				t.Setenv(k, v)
			}

			cfg, _, err := LoadConfig()
			if err != nil {
				t.Fatalf("LoadConfig() error: %v", err)
			}
			tt.check(t, cfg)
		})
	}
}

// OIDC HTTPS validation tests

func TestValidate_OIDCIssuerHTTPSInProduction(t *testing.T) {
	t.Parallel()

	t.Run("production rejects HTTP issuer URL", func(t *testing.T) {
		t.Parallel()
		cfg := validConfig()
		cfg.Environment = "production"
		cfg.AuthMode = "oidc"
		cfg.OIDCIssuerURL = "http://issuer.example.com"
		cfg.OIDCAudience = "test-audience"
		cfg.OIDCRedirectURL = "https://kubeglass.example.com/auth/callback"
		_, err := cfg.Validate()
		if err == nil {
			t.Fatal("expected error for HTTP OIDC issuer URL in production")
		}
		if !strings.Contains(err.Error(), "HTTPS") {
			t.Errorf("error should mention HTTPS: %v", err)
		}
	})

	t.Run("production accepts HTTPS issuer URL", func(t *testing.T) {
		t.Parallel()
		cfg := validConfig()
		cfg.Environment = "production"
		cfg.AuthMode = "oidc"
		cfg.OIDCIssuerURL = "https://issuer.example.com"
		cfg.OIDCAudience = "test-audience"
		cfg.OIDCRedirectURL = "https://kubeglass.example.com/auth/callback"
		if _, err := cfg.Validate(); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
	})

	t.Run("development allows HTTP issuer URL", func(t *testing.T) {
		t.Parallel()
		cfg := validConfig()
		cfg.Environment = "development"
		cfg.AuthMode = "oidc"
		cfg.OIDCIssuerURL = "http://localhost:5556"
		cfg.OIDCAudience = "test-audience"
		cfg.OIDCRedirectURL = "https://kubeglass.example.com/auth/callback"
		if _, err := cfg.Validate(); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
	})
}

// MaxDynamicBodySize validation tests

func TestValidate_MaxDynamicBodySizeConstraint(t *testing.T) {
	t.Parallel()

	t.Run("dynamic < request body size is rejected", func(t *testing.T) {
		t.Parallel()
		cfg := validConfig()
		cfg.MaxRequestBodySize = 10 << 20 // 10 MiB
		cfg.MaxDynamicBodySize = 5 << 20  // 5 MiB - less than general limit
		_, err := cfg.Validate()
		if err == nil {
			t.Fatal("expected error when MaxDynamicBodySize < MaxRequestBodySize")
		}
		if !strings.Contains(err.Error(), "max_dynamic_body_size") {
			t.Errorf("error should mention max_dynamic_body_size: %v", err)
		}
	})

	t.Run("dynamic == request body size is accepted", func(t *testing.T) {
		t.Parallel()
		cfg := validConfig()
		cfg.MaxRequestBodySize = 5 << 20
		cfg.MaxDynamicBodySize = 5 << 20
		if _, err := cfg.Validate(); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
	})

	t.Run("dynamic > request body size is accepted", func(t *testing.T) {
		t.Parallel()
		cfg := validConfig()
		cfg.MaxRequestBodySize = 1 << 20
		cfg.MaxDynamicBodySize = 5 << 20
		if _, err := cfg.Validate(); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
	})
}

// Redacted tests

func TestRedacted(t *testing.T) {
	t.Parallel()

	cfg := validConfig()
	cfg.TLSCert = "/path/to/cert.pem"
	cfg.TLSKey = "/path/to/key.pem"

	redacted := cfg.Redacted()

	// Sensitive fields must be masked.
	if redacted.TLSCert != "**REDACTED**" {
		t.Errorf("TLSCert = %q, want %q", redacted.TLSCert, "**REDACTED**")
	}
	if redacted.TLSKey != "**REDACTED**" {
		t.Errorf("TLSKey = %q, want %q", redacted.TLSKey, "**REDACTED**")
	}

	// Non-sensitive fields must be preserved.
	if redacted.Port != cfg.Port {
		t.Errorf("Port = %d, want %d", redacted.Port, cfg.Port)
	}
	if redacted.Environment != cfg.Environment {
		t.Errorf("Environment = %q, want %q", redacted.Environment, cfg.Environment)
	}

	// Original must not be modified.
	if cfg.TLSKey != "/path/to/key.pem" {
		t.Error("Redacted() modified the original config")
	}
}

func TestRedacted_EmptyFieldsNotMasked(t *testing.T) {
	t.Parallel()

	cfg := validConfig()
	// Leave sensitive fields empty.
	redacted := cfg.Redacted()

	if redacted.TLSCert != "" {
		t.Errorf("empty TLSCert should stay empty, got %q", redacted.TLSCert)
	}
	if redacted.TLSKey != "" {
		t.Errorf("empty TLSKey should stay empty, got %q", redacted.TLSKey)
	}
}

// IsProduction tests

func TestIsProduction(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		env  string
		want bool
	}{
		{name: "production returns true", env: "production", want: true},
		{name: "development returns false", env: "development", want: false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			cfg := validConfig()
			cfg.Environment = tt.env
			if got := cfg.IsProduction(); got != tt.want {
				t.Errorf("IsProduction() = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestValidate_OIDCRedirectURL(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name, url  string
		production bool
		wantErr    string
	}{
		{name: "https", url: "https://kubeglass.example.com/auth/callback"},
		{name: "http on loopback in production", url: "http://127.0.0.1:8090/auth/callback", production: true},
		{name: "http in development", url: "http://kubeglass.internal:8090/auth/callback"},
		{name: "missing turns browser sign-in off", url: ""},
		{name: "relative", url: "/auth/callback", wantErr: "absolute"},
		{name: "query", url: "https://kubeglass.example.com/auth/callback?x=1", wantErr: "absolute"},
		{name: "other path", url: "https://kubeglass.example.com/callback", wantErr: "/auth/callback"},
		{name: "http in production", url: "http://kubeglass.example.com/auth/callback", production: true, wantErr: "HTTPS"},
		{name: "not http", url: "javascript://kubeglass.example.com/auth/callback", wantErr: "absolute"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			cfg := validConfig()
			cfg.AuthMode = "oidc"
			cfg.OIDCIssuerURL = "https://issuer.example.com"
			cfg.OIDCClientID = "kubeglass"
			cfg.OIDCRedirectURL = tt.url
			if tt.production {
				cfg.Environment = "production"
			}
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

func TestValidate_OIDCNeedsAClient(t *testing.T) {
	t.Parallel()
	cfg := validConfig()
	cfg.AuthMode = "oidc"
	cfg.OIDCIssuerURL = "https://issuer.example.com"
	cfg.OIDCRedirectURL = "https://kubeglass.example.com/auth/callback"
	if _, err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "oidc_client_id") {
		t.Fatalf("err = %v, want one about oidc_client_id", err)
	}
}

// An oidc setup from before browser sign-in (issuer and audience, no
// redirect URI) still starts: with bearer tokens only, and one warning
// that says what to set.
func TestValidate_OIDCBearerOnly(t *testing.T) {
	t.Parallel()
	cfg := validConfig()
	cfg.AuthMode = "oidc"
	cfg.OIDCIssuerURL = "https://issuer.example.com"
	cfg.OIDCAudience = "kubernetes"
	cfg.Environment = "production"
	warnings, err := cfg.Validate()
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var signInWarnings []string
	for _, w := range warnings {
		if strings.Contains(w, "browser sign-in is off") {
			signInWarnings = append(signInWarnings, w)
		}
	}
	if len(signInWarnings) != 1 || !strings.Contains(signInWarnings[0], "KUBEGLASS_OIDC_REDIRECT_URL") ||
		!strings.Contains(signInWarnings[0], "KUBEGLASS_OIDC_CLIENT_ID") {
		t.Errorf("warnings = %q, want one naming KUBEGLASS_OIDC_REDIRECT_URL and KUBEGLASS_OIDC_CLIENT_ID", warnings)
	}
	if cfg.OIDCBrowserSignIn() {
		t.Error("OIDCBrowserSignIn() = true without a redirect URI")
	}

	cfg.OIDCRedirectURL = "https://kubeglass.example.com/auth/callback"
	warnings, err = cfg.Validate()
	if err != nil {
		t.Fatalf("with a redirect URI: unexpected error: %v", err)
	}
	for _, w := range warnings {
		if strings.Contains(w, "browser sign-in is off") {
			t.Errorf("with a redirect URI: warning %q", w)
		}
	}
	if !cfg.OIDCBrowserSignIn() {
		t.Error("OIDCBrowserSignIn() = false with a redirect URI and the audience as client ID")
	}
}

func TestOIDCBrowserSignIn_OnlyInOIDCMode(t *testing.T) {
	t.Parallel()
	cfg := &AppConfig{AuthMode: "token", OIDCClientID: "kubeglass", OIDCRedirectURL: "https://kubeglass.example.com/auth/callback"}
	if cfg.OIDCBrowserSignIn() {
		t.Error("OIDCBrowserSignIn() = true in token mode")
	}
	cfg.AuthMode = "oidc"
	if !cfg.OIDCBrowserSignIn() {
		t.Error("OIDCBrowserSignIn() = false with a client ID and redirect URI")
	}
	cfg.OIDCClientID = ""
	if cfg.OIDCBrowserSignIn() {
		t.Error("OIDCBrowserSignIn() = true without a client ID")
	}
}

func TestOIDCClient_DefaultsToEachOther(t *testing.T) {
	t.Parallel()
	if id, aud := (&AppConfig{OIDCAudience: "kubernetes"}).OIDCClient(); id != "kubernetes" || aud != "kubernetes" {
		t.Errorf("audience only: got %q, %q", id, aud)
	}
	if id, aud := (&AppConfig{OIDCClientID: "kubeglass"}).OIDCClient(); id != "kubeglass" || aud != "kubeglass" {
		t.Errorf("client only: got %q, %q", id, aud)
	}
	if id, aud := (&AppConfig{OIDCClientID: "kubeglass", OIDCAudience: "kubernetes"}).OIDCClient(); id != "kubeglass" || aud != "kubernetes" {
		t.Errorf("both: got %q, %q", id, aud)
	}
}

func TestOIDCScopeList(t *testing.T) {
	t.Parallel()
	got := (&AppConfig{OIDCScopes: "profile, email groups offline_access openid"}).OIDCScopeList()
	want := []string{"openid", "profile", "email", "groups", "offline_access"}
	if !slices.Equal(got, want) {
		t.Errorf("scopes = %v, want %v", got, want)
	}
	if got := (&AppConfig{}).OIDCScopeList(); !slices.Equal(got, []string{"openid"}) {
		t.Errorf("empty scopes = %v, want [openid]", got)
	}
}

func TestDecodeSessionKey(t *testing.T) {
	t.Parallel()
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i)
	}
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawURLEncoding} {
		got, err := DecodeSessionKey(enc.EncodeToString(key))
		if err != nil || !bytes.Equal(got, key) {
			t.Errorf("DecodeSessionKey(%s) = %x, %v", enc.EncodeToString(key), got, err)
		}
	}
	if _, err := DecodeSessionKey(base64.StdEncoding.EncodeToString(key[:16])); err == nil {
		t.Error("a 16-byte key should be refused")
	}
	if _, err := DecodeSessionKey("not base64!"); err == nil {
		t.Error("a value that isn't base64 should be refused")
	}

	cfg := validConfig()
	cfg.SessionKey = "short"
	if _, err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "session_key") {
		t.Errorf("Validate with a bad session key: err = %v", err)
	}
}

func TestRedacted_HidesOIDCSecrets(t *testing.T) {
	t.Parallel()
	cfg := &AppConfig{OIDCClientSecret: "client-secret", SessionKey: "session-key"}
	r := cfg.Redacted()
	if r.OIDCClientSecret == "client-secret" || r.SessionKey == "session-key" {
		t.Errorf("Redacted kept a secret: %+v", r)
	}
	data, _ := json.Marshal(cfg)
	if bytes.Contains(data, []byte("client-secret")) || bytes.Contains(data, []byte("session-key")) {
		t.Errorf("JSON includes a secret: %s", data)
	}
}

// KUBEGLASS_UPDATE_CHECK=false turns update checks off.
func TestUpdateCheckFromEnv(t *testing.T) {
	// NOT parallel - LoadConfig reads environment variables.
	t.Setenv("KUBEGLASS_UPDATE_CHECK", "false")
	cfg, _, err := LoadConfig()
	if err != nil {
		t.Fatalf("LoadConfig() error: %v", err)
	}
	if cfg.UpdateCheck {
		t.Error("UpdateCheck = true with KUBEGLASS_UPDATE_CHECK=false")
	}
}
