// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// validateContextName - kubeconfig context name validation

func TestValidateContextName(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		input   string
		wantErr bool
	}{
		{name: "simple name", input: "minikube", wantErr: false},
		{name: "AWS ARN style", input: "arn:aws:eks:us-east-1:123456789:cluster/my-cluster", wantErr: false},
		{name: "GKE style", input: "gke_my-project_us-central1_my-cluster", wantErr: false},
		{name: "email-like", input: "user@cluster.example.com", wantErr: false},
		{name: "with dots", input: "dev.cluster.local", wantErr: false},
		{name: "with slashes", input: "org/team/cluster", wantErr: false},
		// Kubeconfig doesn't limit a context's name, and these are in real
		// ones. A name is used only as a key, in JSON and through the
		// kubeconfig: never on a command line or as a file's name.
		{name: "spaces", input: "my cluster", wantErr: false},
		{name: "plus", input: "dev+test", wantErr: false},
		{name: "tilde", input: "~home", wantErr: false},
		{name: "parentheses", input: "prod (eu)", wantErr: false},
		{name: "outside ASCII", input: "本番", wantErr: false},
		{name: "Latin-1 letters", input: "café-prod", wantErr: false},
		{name: "starts with hyphen", input: "-dev", wantErr: false},
		{name: "shell characters", input: "cluster;rm -rf /", wantErr: false},
		{name: "dots and slashes", input: "../../../etc/passwd", wantErr: false},
		{name: "max length", input: strings.Repeat("a", 253), wantErr: false},
		{name: "max length outside ASCII", input: strings.Repeat("番", 253), wantErr: false},
		{name: "empty", input: "", wantErr: true},
		{name: "too long", input: strings.Repeat("a", 254), wantErr: true},
		{name: "too long outside ASCII", input: strings.Repeat("番", 254), wantErr: true},
		{name: "newline", input: "cluster\ninjection", wantErr: true},
		{name: "tab", input: "a\tb", wantErr: true},
		{name: "null byte", input: "cluster\x00bad", wantErr: true},
		{name: "delete", input: "a\x7fb", wantErr: true},
		{name: "C1 control", input: "a\u0085b", wantErr: true},
		{name: "not UTF-8", input: "caf\xe9", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			err := validateContextName(tt.input)
			if (err != nil) != tt.wantErr {
				t.Errorf("validateContextName(%q) error = %v, wantErr %v", tt.input, err, tt.wantErr)
			}
		})
	}
}

// validateResourceName - K8s resource name (DNS subdomain) validation

func TestValidateResourceName(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		input   string
		wantErr bool
	}{
		{name: "valid pod name", input: "nginx-deployment-abc123", wantErr: false},
		{name: "valid with dots", input: "my.resource.name", wantErr: false},
		{name: "empty", input: "", wantErr: true},
		{name: "too long", input: strings.Repeat("a", 254), wantErr: true},
		{name: "max length 253", input: strings.Repeat("a", 253), wantErr: false},
		{name: "uppercase rejected", input: "MyPod", wantErr: true},
		{name: "starts with hyphen", input: "-bad", wantErr: true},
		{name: "special chars", input: "pod;injection", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			err := validateResourceName(tt.input)
			if (err != nil) != tt.wantErr {
				t.Errorf("validateResourceName(%q) error = %v, wantErr %v", tt.input, err, tt.wantErr)
			}
		})
	}
}

// validateK8sNamespace - Kubernetes namespace validation

func TestValidateK8sNamespace(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		input   string
		wantErr bool
	}{
		{name: "default", input: "default", wantErr: false},
		{name: "kube-system", input: "kube-system", wantErr: false},
		{name: "with numbers", input: "team42", wantErr: false},
		{name: "empty", input: "", wantErr: true},
		{name: "too long", input: strings.Repeat("a", 64), wantErr: true},
		{name: "max 63", input: strings.Repeat("a", 63), wantErr: false},
		{name: "uppercase", input: "Default", wantErr: true},
		{name: "underscores", input: "my_namespace", wantErr: true},
		{name: "dots", input: "my.namespace", wantErr: true},
		{name: "starts with hyphen", input: "-bad", wantErr: true},
		{name: "ends with hyphen", input: "bad-", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			err := validateK8sNamespace(tt.input)
			if (err != nil) != tt.wantErr {
				t.Errorf("validateK8sNamespace(%q) error = %v, wantErr %v", tt.input, err, tt.wantErr)
			}
		})
	}
}

// validateDynamicPathVars - group/version/resource validation

func TestValidateDynamicPathVars(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name     string
		group    string
		version  string
		resource string
		wantErr  bool
	}{
		{name: "core pods", group: "", version: "v1", resource: "pods", wantErr: false},
		{name: "apps deployments", group: "apps", version: "v1", resource: "deployments", wantErr: false},
		{name: "openshift routes", group: "route.openshift.io", version: "v1", resource: "routes", wantErr: false},
		{name: "beta version", group: "networking.k8s.io", version: "v1beta1", resource: "ingresses", wantErr: false},
		{name: "alpha version", group: "storage.k8s.io", version: "v2alpha1", resource: "csidrivers", wantErr: false},
		{name: "invalid group chars", group: "my_group", version: "v1", resource: "things", wantErr: true},
		// The API server takes any DNS-1035 label as a CRD's version and plural.
		{name: "azure service operator version", group: "dbforpostgresql.azure.com", version: "v1api20230501", resource: "flexibleservers", wantErr: false},
		{name: "azure storage version", group: "x.azure.com", version: "v1api20230501storage", resource: "things", wantErr: false},
		{name: "plural with a hyphen", group: "k8s.cni.example.com", version: "v1", resource: "network-attachment-definitions", wantErr: false},
		{name: "invalid version uppercase", group: "", version: "V1", resource: "pods", wantErr: true},
		{name: "invalid version digit first", group: "", version: "1v", resource: "pods", wantErr: true},
		{name: "invalid version slash", group: "", version: "v1/x", resource: "pods", wantErr: true},
		{name: "invalid resource underscore", group: "", version: "v1", resource: "a_b", wantErr: true},
		{name: "invalid resource dots", group: "", version: "v1", resource: "..", wantErr: true},
		{name: "invalid group double dot", group: "a..b", version: "v1", resource: "things", wantErr: true},
		{name: "invalid resource uppercase", group: "", version: "v1", resource: "Pods", wantErr: true},
		{name: "invalid resource special", group: "", version: "v1", resource: "pods;drop", wantErr: true},
		{name: "path traversal in group", group: "../etc", version: "v1", resource: "pods", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			err := validateDynamicPathVars(tt.group, tt.version, tt.resource)
			if (err != nil) != tt.wantErr {
				t.Errorf("validateDynamicPathVars(%q, %q, %q) error = %v, wantErr %v",
					tt.group, tt.version, tt.resource, err, tt.wantErr)
			}
		})
	}
}

// redactUnstructuredSecret - secret field redaction

func TestRedactUnstructuredSecret(t *testing.T) {
	t.Parallel()

	t.Run("redacts data and stringData fields", func(t *testing.T) {
		t.Parallel()
		obj := map[string]any{
			"kind":       "Secret",
			"apiVersion": "v1",
			"data": map[string]any{
				"token":    "c2VjcmV0",
				"password": "cDRzc3dvcmQ=",
			},
			"stringData": map[string]any{
				"config": "sensitive config",
			},
		}
		redactUnstructuredSecret(obj)

		data := obj["data"].(map[string]any)
		if data["token"] != "REDACTED" || data["password"] != "REDACTED" {
			t.Errorf("data not redacted: %v", data)
		}
		stringData := obj["stringData"].(map[string]any)
		if stringData["config"] != "REDACTED" {
			t.Errorf("stringData not redacted: %v", stringData)
		}
	})

	t.Run("skips non-Secret kind", func(t *testing.T) {
		t.Parallel()
		obj := map[string]any{
			"kind": "ConfigMap",
			"data": map[string]any{
				"key": "value",
			},
		}
		redactUnstructuredSecret(obj)

		data := obj["data"].(map[string]any)
		if data["key"] != "value" {
			t.Errorf("ConfigMap data should not be redacted: %v", data)
		}
	})

	t.Run("handles missing kind (defaults to redact)", func(t *testing.T) {
		t.Parallel()
		obj := map[string]any{
			"data": map[string]any{
				"secret": "value",
			},
		}
		redactUnstructuredSecret(obj)

		data := obj["data"].(map[string]any)
		if data["secret"] != "REDACTED" {
			t.Errorf("should redact when kind is missing: %v", data)
		}
	})

	t.Run("handles non-map data field", func(t *testing.T) {
		t.Parallel()
		obj := map[string]any{
			"kind": "Secret",
			"data": "not-a-map",
		}
		// Should not panic.
		redactUnstructuredSecret(obj)
		if obj["data"] != "not-a-map" {
			t.Errorf("non-map data should be left unchanged")
		}
	})

	t.Run("handles empty object", func(t *testing.T) {
		t.Parallel()
		obj := map[string]any{}
		redactUnstructuredSecret(obj)
		// Should not panic.
	})
}

// isSecretResource - core group secret detection

func TestIsSecretResource(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name     string
		group    string
		resource string
		expected bool
	}{
		{name: "core secrets", group: "", resource: "secrets", expected: true},
		{name: "non-core secrets", group: "apps", resource: "secrets", expected: false},
		{name: "core non-secret", group: "", resource: "configmaps", expected: false},
		{name: "both wrong", group: "apps", resource: "deployments", expected: false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := isSecretResource(tt.group, tt.resource)
			if got != tt.expected {
				t.Errorf("isSecretResource(%q, %q) = %v, want %v", tt.group, tt.resource, got, tt.expected)
			}
		})
	}
}

// parseInt64 - convenience int64 parser

func TestParseInt64(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		input   string
		want    int64
		wantErr bool
	}{
		{name: "positive", input: "42", want: 42},
		{name: "zero", input: "0", want: 0},
		{name: "negative", input: "-100", want: -100},
		{name: "large", input: "9223372036854775807", want: 9223372036854775807},
		{name: "empty", input: "", wantErr: true},
		{name: "not a number", input: "abc", wantErr: true},
		{name: "float", input: "3.14", wantErr: true},
		{name: "overflow", input: "9223372036854775808", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got, err := parseInt64(tt.input)
			if (err != nil) != tt.wantErr {
				t.Errorf("parseInt64(%q) error = %v, wantErr %v", tt.input, err, tt.wantErr)
				return
			}
			if !tt.wantErr && got != tt.want {
				t.Errorf("parseInt64(%q) = %d, want %d", tt.input, got, tt.want)
			}
		})
	}
}

// callerSource - runtime caller formatting

func TestCallerSource(t *testing.T) {
	t.Parallel()

	t.Run("returns file and line", func(t *testing.T) {
		t.Parallel()
		result := callerSource(1)
		// Should return something like "api/validation_test.go:NNN"
		if result == "unknown" {
			t.Error("callerSource(1) returned 'unknown'")
		}
		if !strings.Contains(result, ".go:") {
			t.Errorf("callerSource(1) = %q, expected to contain '.go:'", result)
		}
	})

	t.Run("invalid skip returns unknown", func(t *testing.T) {
		t.Parallel()
		result := callerSource(999)
		if result != "unknown" {
			t.Errorf("callerSource(999) = %q, want 'unknown'", result)
		}
	})
}

// queryParam - query parameter extraction with default

func TestQueryParam(t *testing.T) {
	t.Parallel()

	t.Run("returns value when present", func(t *testing.T) {
		t.Parallel()
		req := httptest.NewRequest(http.MethodGet, "/test?namespace=kube-system", nil)
		got := queryParam(req, "namespace", "default")
		if got != "kube-system" {
			t.Errorf("queryParam(namespace) = %q, want %q", got, "kube-system")
		}
	})

	t.Run("returns default when absent", func(t *testing.T) {
		t.Parallel()
		req := httptest.NewRequest(http.MethodGet, "/test", nil)
		got := queryParam(req, "namespace", "default")
		if got != "default" {
			t.Errorf("queryParam(namespace) = %q, want %q", got, "default")
		}
	})

	t.Run("returns default when empty", func(t *testing.T) {
		t.Parallel()
		req := httptest.NewRequest(http.MethodGet, "/test?namespace=", nil)
		got := queryParam(req, "namespace", "default")
		if got != "default" {
			t.Errorf("queryParam(namespace) = %q, want %q", got, "default")
		}
	})
}

// writeJSON - JSON response writer

func TestWriteJSON(t *testing.T) {
	t.Parallel()

	t.Run("writes valid JSON with correct status", func(t *testing.T) {
		t.Parallel()
		w := httptest.NewRecorder()
		data := Response{Data: map[string]string{"key": "value"}}
		writeJSON(w, http.StatusOK, data)

		resp := w.Result()
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			t.Errorf("status = %d, want %d", resp.StatusCode, http.StatusOK)
		}
		ct := resp.Header.Get("Content-Type")
		if !strings.HasPrefix(ct, "application/json") {
			t.Errorf("Content-Type = %q, want prefix %q", ct, "application/json")
		}

		var body Response
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
			t.Fatalf("failed to decode response: %v", err)
		}
	})

	t.Run("writes created status", func(t *testing.T) {
		t.Parallel()
		w := httptest.NewRecorder()
		writeJSON(w, http.StatusCreated, map[string]string{"id": "123"})

		if w.Code != http.StatusCreated {
			t.Errorf("status = %d, want %d", w.Code, http.StatusCreated)
		}
	})
}

// SetProductionMode - production mode toggle

func TestSetProductionMode(t *testing.T) {
	// Cannot use t.Parallel() since this mutates a package-level variable.
	// Save and restore the original value.
	original := productionMode.Load()
	defer SetProductionMode(original)

	SetProductionMode(true)
	if !productionMode.Load() {
		t.Error("expected productionMode to be true after SetProductionMode(true)")
	}

	SetProductionMode(false)
	if productionMode.Load() {
		t.Error("expected productionMode to be false after SetProductionMode(false)")
	}
}

// Each server sets production mode as it registers its routes, and the
// server package's tests run several at once, while others answer
// requests with errors.
func TestSetProductionMode_WhileErrorsAreWritten(t *testing.T) {
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() { SetProductionMode(false) })
		wg.Go(func() {
			writeDetailedError(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/test", nil), http.StatusInternalServerError, ErrCodeInternalError, "error", "detail")
		})
	}
	wg.Wait()
}

// pathVar - mux path variable extraction

func TestPathVar_NoMuxVars(t *testing.T) {
	t.Parallel()

	req := httptest.NewRequest(http.MethodGet, "/test", nil)
	got := req.PathValue("name")
	if got != "" {
		t.Errorf("pathVar without mux vars = %q, want empty", got)
	}
}

// requireQueryParam - required query parameter extraction

func TestRequireQueryParam(t *testing.T) {
	t.Parallel()

	t.Run("returns value when present", func(t *testing.T) {
		t.Parallel()
		req := httptest.NewRequest(http.MethodGet, "/test?name=hello", nil)
		w := httptest.NewRecorder()

		val, ok := requireQueryParam(w, req, "name")
		if !ok {
			t.Error("requireQueryParam should return ok=true")
		}
		if val != "hello" {
			t.Errorf("requireQueryParam = %q, want %q", val, "hello")
		}
	})

	t.Run("writes error when absent", func(t *testing.T) {
		t.Parallel()
		req := httptest.NewRequest(http.MethodGet, "/test", nil)
		w := httptest.NewRecorder()

		val, ok := requireQueryParam(w, req, "name")
		if ok {
			t.Error("requireQueryParam should return ok=false for missing param")
		}
		if val != "" {
			t.Errorf("requireQueryParam = %q, want empty", val)
		}
		if w.Code != http.StatusBadRequest {
			t.Errorf("status = %d, want %d", w.Code, http.StatusBadRequest)
		}
	})
}

// validatePropagationPolicy - deletion propagation policy validation

func TestValidatePropagationPolicy(t *testing.T) {
	t.Parallel()

	validPolicies := []string{"Orphan", "Background", "Foreground"}
	for _, policy := range validPolicies {
		t.Run("valid_"+policy, func(t *testing.T) {
			t.Parallel()
			req := httptest.NewRequest(http.MethodDelete, "/test", nil)
			w := httptest.NewRecorder()

			p, ok := validatePropagationPolicy(w, req, policy)
			if !ok {
				t.Errorf("validatePropagationPolicy(%q) ok = false, want true", policy)
			}
			if p == nil {
				t.Fatalf("validatePropagationPolicy(%q) returned nil pointer", policy)
			}
			if string(*p) != policy {
				t.Errorf("validatePropagationPolicy(%q) = %q, want %q", policy, *p, policy)
			}
		})
	}

	t.Run("empty returns nil pointer and true", func(t *testing.T) {
		t.Parallel()
		req := httptest.NewRequest(http.MethodDelete, "/test", nil)
		w := httptest.NewRecorder()

		p, ok := validatePropagationPolicy(w, req, "")
		if !ok {
			t.Error("validatePropagationPolicy('') ok = false, want true")
		}
		if p != nil {
			t.Errorf("validatePropagationPolicy('') = %v, want nil", p)
		}
	})

	t.Run("invalid policy returns error", func(t *testing.T) {
		t.Parallel()
		req := httptest.NewRequest(http.MethodDelete, "/test", nil)
		w := httptest.NewRecorder()

		p, ok := validatePropagationPolicy(w, req, "Invalid")
		if ok {
			t.Error("validatePropagationPolicy('Invalid') ok = true, want false")
		}
		if p != nil {
			t.Errorf("validatePropagationPolicy('Invalid') = %v, want nil", p)
		}
		if w.Code != http.StatusBadRequest {
			t.Errorf("status = %d, want %d", w.Code, http.StatusBadRequest)
		}
	})
}

// Regex patterns - validate the compiled patterns match expected inputs

func TestRegexPatterns(t *testing.T) {
	t.Parallel()

	t.Run("k8sNamespaceRegex", func(t *testing.T) {
		t.Parallel()
		valid := []string{"default", "kube-system", "a"}
		invalid := []string{"-bad", "Bad", "with_under", "a.b"}
		for _, v := range valid {
			if !k8sNamespaceRegex.MatchString(v) {
				t.Errorf("k8sNamespaceRegex should match %q", v)
			}
		}
		for _, v := range invalid {
			if k8sNamespaceRegex.MatchString(v) {
				t.Errorf("k8sNamespaceRegex should NOT match %q", v)
			}
		}
	})
}
