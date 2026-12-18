// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	chart "helm.sh/helm/v4/pkg/chart/v2"
	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
	rbacv1 "k8s.io/api/rbac/v1"

	"github.com/kubeglass/kubeglass/internal/audit"
)

// image_handlers.go

func TestParseImageRef(t *testing.T) {
	t.Parallel()
	tests := []struct {
		image        string
		wantRegistry string
		wantRepo     string
		wantTag      string
	}{
		// Standard Docker Hub short name
		{"nginx", "docker.io", "library/nginx", "latest"},
		// Docker Hub with tag
		{"nginx:1.25", "docker.io", "library/nginx", "1.25"},
		// Docker Hub user repo
		{"myuser/myapp:v2", "docker.io", "myuser/myapp", "v2"},
		// Private registry
		{"ghcr.io/org/app:v1.0", "ghcr.io", "org/app", "v1.0"},
		// Registry with port
		{"localhost:5000/myapp:dev", "localhost:5000", "myapp", "dev"},
		// Digest reference
		{"nginx@sha256:abc123", "docker.io", "library/nginx", "sha256:abc123"},
		// Private registry with digest
		{"gcr.io/project/app@sha256:def456", "gcr.io", "project/app", "sha256:def456"},
		// Localhost
		{"localhost/myapp:v3", "localhost", "myapp", "v3"},
		// No tag implies latest
		{"gcr.io/project/app", "gcr.io", "project/app", "latest"},
	}
	for _, tc := range tests {
		t.Run(tc.image, func(t *testing.T) {
			reg, repo, tag := parseImageRef(tc.image)
			if reg != tc.wantRegistry {
				t.Errorf("registry = %q, want %q", reg, tc.wantRegistry)
			}
			if repo != tc.wantRepo {
				t.Errorf("repo = %q, want %q", repo, tc.wantRepo)
			}
			if tag != tc.wantTag {
				t.Errorf("tag = %q, want %q", tag, tc.wantTag)
			}
		})
	}
}

// promquery_handlers.go

func TestParseTimeParam(t *testing.T) {
	t.Parallel()
	fallback := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)

	t.Run("empty returns fallback", func(t *testing.T) {
		got, err := parseTimeParam("", fallback)
		if err != nil {
			t.Fatal(err)
		}
		if !got.Equal(fallback) {
			t.Errorf("got %v, want %v", got, fallback)
		}
	})

	t.Run("RFC-3339", func(t *testing.T) {
		input := "2025-06-15T10:30:00Z"
		got, err := parseTimeParam(input, fallback)
		if err != nil {
			t.Fatal(err)
		}
		want := time.Date(2025, 6, 15, 10, 30, 0, 0, time.UTC)
		if !got.Equal(want) {
			t.Errorf("got %v, want %v", got, want)
		}
	})

	t.Run("Unix timestamp", func(t *testing.T) {
		input := "1700000000"
		got, err := parseTimeParam(input, fallback)
		if err != nil {
			t.Fatal(err)
		}
		want := time.Unix(1700000000, 0)
		if !got.Equal(want) {
			t.Errorf("got %v, want %v", got, want)
		}
	})

	t.Run("invalid format", func(t *testing.T) {
		_, err := parseTimeParam("not-a-time", fallback)
		if err == nil {
			t.Error("expected error for invalid format")
		}
	})
}

func TestAutoStep(t *testing.T) {
	t.Parallel()
	now := time.Now()
	tests := []struct {
		name     string
		duration time.Duration
		want     time.Duration
	}{
		{"10m range", 10 * time.Minute, 5 * time.Second},
		{"30m range", 30 * time.Minute, 15 * time.Second},
		{"3h range", 3 * time.Hour, 1 * time.Minute},
		{"12h range", 12 * time.Hour, 5 * time.Minute},
		{"3d range", 3 * 24 * time.Hour, 30 * time.Minute},
		{"30d range", 30 * 24 * time.Hour, 1 * time.Hour},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := autoStep(now, now.Add(tc.duration))
			if got != tc.want {
				t.Errorf("autoStep(%v) = %v, want %v", tc.duration, got, tc.want)
			}
		})
	}
}

// vuln_handlers.go

func TestVulnSeverityRank(t *testing.T) {
	t.Parallel()
	tests := []struct {
		sev  string
		want int
	}{
		{"CRITICAL", 0},
		{"HIGH", 1},
		{"MEDIUM", 2},
		{"LOW", 3},
		{"UNKNOWN", 4},
		{"", 4},
	}
	for _, tc := range tests {
		if got := vulnSeverityRank(tc.sev); got != tc.want {
			t.Errorf("vulnSeverityRank(%q) = %d, want %d", tc.sev, got, tc.want)
		}
	}
}

// rbac_mutation_handlers.go

func TestRulesGrant(t *testing.T) {
	t.Parallel()
	rules := []rbacv1.PolicyRule{
		{APIGroups: []string{""}, Verbs: []string{"get", "list"}, Resources: []string{"pods"}},
		{APIGroups: []string{""}, Verbs: []string{"*"}, Resources: []string{"configmaps"}},
		{APIGroups: []string{"*"}, Verbs: []string{"create"}, Resources: []string{"*"}},
		{APIGroups: []string{"example.com"}, Verbs: []string{"delete"}, Resources: []string{"*"}},
		{APIGroups: []string{"apps"}, Verbs: []string{"patch"}, Resources: []string{"deployments"}},
		{APIGroups: []string{""}, Verbs: []string{"update"}, Resources: []string{"*"}},
		{APIGroups: []string{""}, Verbs: []string{"get"}, Resources: []string{"secrets"}, ResourceNames: []string{"tls-cert", "app-token"}},
		{APIGroups: []string{"apps"}, Verbs: []string{"get"}, Resources: []string{"*/scale"}},
	}
	// As the cluster's discovery resolves them; widgets are served nowhere.
	resolve := testResolve

	tests := []struct {
		verb     string
		resource string
		want     bool
		names    []string
	}{
		{"get", "pods", true, nil},
		{"list", "pods", true, nil},
		{"delete", "pods", false, nil},
		{"delete", "configmaps", true, nil}, // wildcard verb
		{"create", "secrets", true, nil},    // wildcard resource
		{"watch", "deployments", false, nil},
		{"delete", "secrets", false, nil},            // a wildcard over another group's resources
		{"delete", "widgets.example.com", true, nil}, // the group named
		{"delete", "widgets", false, nil},            // a group unknown: only a wildcard over every group
		{"patch", "deployments", true, nil},          // resolved to apps
		{"patch", "deployments.apps", true, nil},
		{"patch", "deployments.extensions", false, nil},
		{"update", "pods", true, nil},         // every core resource
		{"update", "deployments", false, nil}, // not apps'
		{"get", "secrets", false, []string{"app-token", "tls-cert"}},
		{"get", "deployments/scale", true, nil},
	}
	for _, tc := range tests {
		t.Run(tc.verb+"_"+tc.resource, func(t *testing.T) {
			full, names, _ := rulesGrant(rules, tc.verb, newAskedResource(tc.resource, resolve))
			if full != tc.want || !slices.Equal(names, tc.names) {
				t.Errorf("rulesGrant(%q, %q) = %v %v, want %v %v", tc.verb, tc.resource, full, names, tc.want, tc.names)
			}
		})
	}
}

// testResolve resolves resources as a cluster's discovery does; widgets
// are served nowhere, and a group given must be the resource's.
func testResolve(name, group string) (string, bool) {
	groups := map[string]string{"pods": "", "configmaps": "", "secrets": "", "deployments": "apps"}
	g, ok := groups[name]
	return g, ok && (group == "" || group == g)
}

// RBAC can't limit create or deletecollection of a resource by name: the
// request names no object. A rule that names objects gives nothing for
// them, and says so; a subresource's create, such as pods/exec, names its
// pod, so names limit it.
func TestRulesGrant_NamesDontLimitCreate(t *testing.T) {
	t.Parallel()
	rules := []rbacv1.PolicyRule{
		{APIGroups: []string{""}, Verbs: []string{"create", "deletecollection", "delete", "get"}, Resources: []string{"secrets"}, ResourceNames: []string{"x"}},
		{APIGroups: []string{""}, Verbs: []string{"create"}, Resources: []string{"pods/exec"}, ResourceNames: []string{"debug-pod"}},
	}
	for _, tc := range []struct {
		verb, resource string
		names          []string
		ignored        bool
	}{
		{"create", "secrets", nil, true},
		{"deletecollection", "secrets", nil, true},
		{"delete", "secrets", []string{"x"}, false},
		{"get", "secrets", []string{"x"}, false},
		{"create", "pods/exec", []string{"debug-pod"}, false},
		{"create", "configmaps", nil, false},
	} {
		full, names, ignored := rulesGrant(rules, tc.verb, newAskedResource(tc.resource, testResolve))
		if full || !slices.Equal(names, tc.names) || ignored != tc.ignored {
			t.Errorf("rulesGrant(%q, %q) = %v %v ignored %v, want false %v ignored %v", tc.verb, tc.resource, full, names, ignored, tc.names, tc.ignored)
		}
	}
}

// A resource is asked about as kubectl names it, in any case; one the
// cluster doesn't serve, in the group given or any, is said to be so.
func TestNewAskedResource_Served(t *testing.T) {
	t.Parallel()
	for asked, want := range map[string]bool{
		"pods": true, "Pods": true, "deployments.apps": true, "Deployments.Apps": true, "pods/log": true,
		"deploy": false, "deployments.extensions": false, "widgets": false, "widgets.example.com": false,
	} {
		if got := newAskedResource(asked, testResolve); got.served != want {
			t.Errorf("newAskedResource(%q).served = %v, want %v", asked, got.served, want)
		}
	}
	if a := newAskedResource("Pods", testResolve); a.resource != "pods" || a.group != "" || a.anyGroup {
		t.Errorf("Pods: %+v, want pods in the core group", a)
	}
}

func TestContainsString(t *testing.T) {
	t.Parallel()
	slice := []string{"a", "b", "c"}
	if !containsString(slice, "b") {
		t.Error("expected true for 'b'")
	}
	if containsString(slice, "d") {
		t.Error("expected false for 'd'")
	}
	if containsString(nil, "a") {
		t.Error("expected false for nil slice")
	}
}

// upgrade_handlers.go

func TestParseMajorMinor(t *testing.T) {
	t.Parallel()
	tests := []struct {
		version   string
		wantMajor int
		wantMinor int
	}{
		{"v1.28.3", 1, 28},
		{"1.27.0", 1, 27},
		{"v1.30", 1, 30},
		{"invalid", 0, 0},
		{"", 0, 0},
	}
	for _, tc := range tests {
		t.Run(tc.version, func(t *testing.T) {
			major, minor := parseMajorMinor(tc.version)
			if major != tc.wantMajor || minor != tc.wantMinor {
				t.Errorf("parseMajorMinor(%q) = (%d, %d), want (%d, %d)",
					tc.version, major, minor, tc.wantMajor, tc.wantMinor)
			}
		})
	}
}

// audit_handlers.go

func TestFilterEvents(t *testing.T) {
	t.Parallel()
	events := []audit.StoredEvent{
		{Event: audit.Event{UserID: "alice", Action: "create"}},
		{Event: audit.Event{UserID: "bob", Action: "delete"}},
		{Event: audit.Event{UserID: "alice", Action: "update"}},
	}

	got := filterEvents(events, func(e audit.StoredEvent) bool {
		return e.UserID == "alice"
	})
	if len(got) != 2 {
		t.Fatalf("expected 2 events, got %d", len(got))
	}
}

func TestAuditToSet(t *testing.T) {
	t.Parallel()

	t.Run("basic", func(t *testing.T) {
		got := auditToSet([]string{"a", "b", "c"})
		if len(got) != 3 || !got["a"] || !got["b"] || !got["c"] {
			t.Errorf("unexpected set: %v", got)
		}
	})

	t.Run("trims whitespace and skips empty", func(t *testing.T) {
		got := auditToSet([]string{"  x  ", "", "  ", "y"})
		if len(got) != 2 || !got["x"] || !got["y"] {
			t.Errorf("unexpected set: %v", got)
		}
	})
}

// helm_sdk_handlers.go

func TestParseHelmValues(t *testing.T) {
	t.Parallel()

	t.Run("empty returns nil", func(t *testing.T) {
		got, err := parseHelmValues("")
		if err != nil {
			t.Fatal(err)
		}
		if got != nil {
			t.Errorf("expected nil, got %v", got)
		}
	})

	t.Run("valid YAML", func(t *testing.T) {
		input := "replicas: 3\nimage:\n  tag: v1.0"
		got, err := parseHelmValues(input)
		if err != nil {
			t.Fatal(err)
		}
		if got["replicas"] == nil {
			t.Fatal("replicas key missing")
		}
		// YAML may unmarshal numbers as int or float depending on library.
		switch v := got["replicas"].(type) {
		case int:
			if v != 3 {
				t.Errorf("replicas = %d, want 3", v)
			}
		case float64:
			if v != 3 {
				t.Errorf("replicas = %f, want 3", v)
			}
		default:
			t.Errorf("unexpected replicas type %T", got["replicas"])
		}
	})

	t.Run("invalid YAML", func(t *testing.T) {
		_, err := parseHelmValues(":::invalid")
		if err == nil {
			t.Error("expected error for invalid YAML")
		}
	})
}

func TestClassifySDKError(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name       string
		err        error
		wantCode   string
		wantStatus int
	}{
		{
			name:       "not found",
			err:        errors.New("release: not found"),
			wantCode:   ErrCodeNotFound,
			wantStatus: http.StatusNotFound,
		},
		{
			name:       "already exists",
			err:        errors.New("release already exists"),
			wantCode:   ErrCodeAlreadyExists,
			wantStatus: http.StatusConflict,
		},
		{
			name:       "timed out",
			err:        errors.New("operation timed out"),
			wantCode:   ErrCodeHelmError,
			wantStatus: http.StatusGatewayTimeout,
		},
		{
			name:       "forbidden",
			err:        errors.New("forbidden by RBAC"),
			wantCode:   ErrCodeForbidden,
			wantStatus: http.StatusForbidden,
		},
		{
			name:       "no deployed releases",
			err:        errors.New(`"myrelease" has no deployed releases`),
			wantCode:   ErrCodeNotFound,
			wantStatus: http.StatusNotFound,
		},
		{
			name:       "missing kind is the chart's error",
			err:        errors.New(`resource mapping not found for name: "x" namespace: "" from "": no matches for kind "ServiceMonitor"`),
			wantCode:   ErrCodeHelmError,
			wantStatus: http.StatusInternalServerError,
		},
		{
			name:       "generic error",
			err:        errors.New("something unexpected"),
			wantCode:   ErrCodeHelmError,
			wantStatus: http.StatusInternalServerError,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			code, status, msg := classifySDKError(tc.err, "install", "myrelease", "default")
			if code != ErrCodeNotFound && code != ErrCodeAlreadyExists && !strings.Contains(msg, tc.err.Error()) {
				t.Errorf("message %q drops Helm's reason", msg)
			}
			if code != tc.wantCode {
				t.Errorf("code = %q, want %q", code, tc.wantCode)
			}
			if status != tc.wantStatus {
				t.Errorf("status = %d, want %d", status, tc.wantStatus)
			}
		})
	}
}

// helm_handlers.go

func TestHelmReleaseToResponse(t *testing.T) {
	t.Parallel()

	t.Run("full release", func(t *testing.T) {
		rel := &release.Release{
			Name:      "my-release",
			Namespace: "default",
			Version:   3,
			Info: &release.Info{
				Status:       common.StatusDeployed,
				LastDeployed: time.Date(2026, 9, 30, 14, 5, 9, 123456789, time.FixedZone("CEST", 2*60*60)),
			},
			Chart: &chart.Chart{
				Metadata: &chart.Metadata{
					Name:       "nginx",
					Version:    "1.2.3",
					AppVersion: "1.25.0",
				},
			},
		}
		got := helmReleaseToResponse(rel)
		if got.Name != "my-release" {
			t.Errorf("Name = %q", got.Name)
		}
		if got.Namespace != "default" {
			t.Errorf("Namespace = %q", got.Namespace)
		}
		if got.Revision != "3" {
			t.Errorf("Revision = %q", got.Revision)
		}
		if got.Status != "deployed" {
			t.Errorf("Status = %q", got.Status)
		}
		if got.Chart != "nginx-1.2.3" {
			t.Errorf("Chart = %q", got.Chart)
		}
		if got.AppVersion != "1.25.0" {
			t.Errorf("AppVersion = %q", got.AppVersion)
		}
		if got.Updated != "2026-09-30T12:05:09Z" {
			t.Errorf("Updated = %q, want RFC 3339 in UTC", got.Updated)
		}
	})

	t.Run("nil info and chart", func(t *testing.T) {
		rel := &release.Release{
			Name:      "bare",
			Namespace: "kube-system",
			Version:   1,
		}
		got := helmReleaseToResponse(rel)
		if got.Status != "" {
			t.Errorf("Status = %q, want empty", got.Status)
		}
		if got.Chart != "" {
			t.Errorf("Chart = %q, want empty", got.Chart)
		}
		if got.Updated != "" {
			t.Errorf("Updated = %q, want empty", got.Updated)
		}
	})
}
