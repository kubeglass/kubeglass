// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"math/big"
	"net/http"
	"testing"
	"time"

	"github.com/rs/zerolog"
	rbacv1 "k8s.io/api/rbac/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// buildPath - crosscluster_handlers.go

func TestBuildPath(t *testing.T) {
	t.Parallel()
	tests := []struct {
		prefix, key, want string
	}{
		{"", "spec", "spec"},
		{"metadata", "name", "metadata.name"},
		{"spec.template.spec", "containers", "spec.template.spec.containers"},
	}
	for _, tc := range tests {
		if got := buildPath(tc.prefix, tc.key); got != tc.want {
			t.Errorf("buildPath(%q, %q) = %q, want %q", tc.prefix, tc.key, got, tc.want)
		}
	}
}

// resourceKey - crosscluster_handlers.go

func TestResourceKey(t *testing.T) {
	t.Parallel()
	tests := []struct {
		ns, name, want string
	}{
		{"default", "my-deploy", "default/my-deploy"},
		{"", "cluster-resource", "/cluster-resource"},
		{"kube-system", "coredns", "kube-system/coredns"},
	}
	for _, tc := range tests {
		if got := resourceKey(tc.ns, tc.name); got != tc.want {
			t.Errorf("resourceKey(%q, %q) = %q, want %q", tc.ns, tc.name, got, tc.want)
		}
	}
}

// gvrString - crosscluster_handlers.go

func TestGVRString(t *testing.T) {
	t.Parallel()
	tests := []struct {
		gvr  schema.GroupVersionResource
		want string
	}{
		{schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}, "apps/v1/deployments"},
		{schema.GroupVersionResource{Group: "", Version: "v1", Resource: "pods"}, "v1/pods"},
		{schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"}, "networking.k8s.io/v1/ingresses"},
	}
	for _, tc := range tests {
		if got := gvrString(tc.gvr); got != tc.want {
			t.Errorf("gvrString(%v) = %q, want %q", tc.gvr, got, tc.want)
		}
	}
}

// buildSkipFieldsSet - crosscluster_handlers.go

func TestBuildSkipFieldsSet(t *testing.T) {
	t.Parallel()

	t.Run("empty uses defaults", func(t *testing.T) {
		got := buildSkipFieldsSet(nil)
		if got == nil {
			t.Fatal("expected non-nil default skip fields set")
		}
		if !got["metadata.uid"] {
			t.Error("expected default set to include metadata.uid")
		}
		if !got["status"] {
			t.Error("expected default set to include status")
		}
	})

	t.Run("custom overrides", func(t *testing.T) {
		got := buildSkipFieldsSet([]string{"spec.replicas", "metadata.labels"})
		if len(got) != 2 {
			t.Errorf("expected 2 entries, got %d", len(got))
		}
		if !got["spec.replicas"] {
			t.Error("expected custom set to include spec.replicas")
		}
		if got["metadata.uid"] {
			t.Error("custom set should not include default fields")
		}
	})
}

// stripSkippedFields - crosscluster_handlers.go

func TestStripSkippedFields(t *testing.T) {
	t.Parallel()

	t.Run("top-level field removal", func(t *testing.T) {
		obj := map[string]any{
			"apiVersion": "v1",
			"kind":       "Pod",
			"status":     map[string]any{"phase": "Running"},
		}
		skipFields := map[string]bool{"status": true}
		stripSkippedFields(obj, skipFields, "")
		if _, ok := obj["status"]; ok {
			t.Error("expected status to be stripped")
		}
		if obj["apiVersion"] != "v1" {
			t.Error("expected apiVersion to remain")
		}
	})

	t.Run("nested field removal", func(t *testing.T) {
		obj := map[string]any{
			"metadata": map[string]any{
				"name":            "my-pod",
				"uid":             "abc-123",
				"resourceVersion": "999",
			},
		}
		skipFields := map[string]bool{
			"metadata.uid":             true,
			"metadata.resourceVersion": true,
		}
		stripSkippedFields(obj, skipFields, "")
		meta := obj["metadata"].(map[string]any)
		if _, ok := meta["uid"]; ok {
			t.Error("expected metadata.uid to be stripped")
		}
		if _, ok := meta["resourceVersion"]; ok {
			t.Error("expected metadata.resourceVersion to be stripped")
		}
		if meta["name"] != "my-pod" {
			t.Error("expected metadata.name to remain")
		}
	})

	t.Run("deeply nested", func(t *testing.T) {
		obj := map[string]any{
			"a": map[string]any{
				"b": map[string]any{
					"c": "deep-value",
					"d": "keep-me",
				},
			},
		}
		skipFields := map[string]bool{"a.b.c": true}
		stripSkippedFields(obj, skipFields, "")
		b := obj["a"].(map[string]any)["b"].(map[string]any)
		if _, ok := b["c"]; ok {
			t.Error("expected a.b.c to be stripped")
		}
		if b["d"] != "keep-me" {
			t.Error("expected a.b.d to remain")
		}
	})
}

// buildDiffSummary - crosscluster_handlers.go

func TestBuildDiffSummary(t *testing.T) {
	t.Parallel()

	t.Run("empty diffs", func(t *testing.T) {
		s := buildDiffSummary(nil)
		if s.Total != 0 || s.Added != 0 || s.Removed != 0 || s.Changed != 0 {
			t.Errorf("expected all zeros, got %+v", s)
		}
	})

	t.Run("mixed diffs", func(t *testing.T) {
		diffs := []FieldDifference{
			{Path: "spec.replicas", Type: "changed"},
			{Path: "spec.strategy", Type: "added"},
			{Path: "metadata.labels.old", Type: "removed"},
			{Path: "spec.template.spec.containers[0].image", Type: "changed"},
		}
		s := buildDiffSummary(diffs)
		if s.Added != 1 {
			t.Errorf("Added = %d, want 1", s.Added)
		}
		if s.Removed != 1 {
			t.Errorf("Removed = %d, want 1", s.Removed)
		}
		if s.Changed != 2 {
			t.Errorf("Changed = %d, want 2", s.Changed)
		}
		if s.Total != 4 {
			t.Errorf("Total = %d, want 4", s.Total)
		}
	})
}

// matchesSortedPrefix - crosscluster_handlers.go

func TestMatchesSortedPrefix(t *testing.T) {
	t.Parallel()

	prefixes := []string{"metadata.annotations", "spec.containers", "spec.template"}

	tests := []struct {
		path string
		want bool
	}{
		{"spec.containers[0].image", true},
		{"spec.template.spec.replicas", true},
		{"metadata.annotations.app", true},
		{"metadata.name", false},
		{"status.phase", false},
		{"spec.replicas", false},
		{"", false},
	}
	for _, tc := range tests {
		got := matchesSortedPrefix(tc.path, prefixes)
		if got != tc.want {
			t.Errorf("matchesSortedPrefix(%q) = %v, want %v", tc.path, got, tc.want)
		}
	}
}

// classifyDriftSeverity - crosscluster_handlers.go

func TestClassifyDriftSeverity(t *testing.T) {
	t.Parallel()

	t.Run("no diffs returns info", func(t *testing.T) {
		if got := classifyDriftSeverity(nil); got != "info" {
			t.Errorf("got %q, want info", got)
		}
	})

	t.Run("critical path", func(t *testing.T) {
		diffs := []FieldDifference{
			{Path: "spec.replicas", Type: "changed"},
		}
		if got := classifyDriftSeverity(diffs); got != "critical" {
			t.Errorf("got %q, want critical", got)
		}
	})

	t.Run("warning path", func(t *testing.T) {
		diffs := []FieldDifference{
			{Path: "metadata.labels.app", Type: "changed"},
		}
		if got := classifyDriftSeverity(diffs); got != "warning" {
			t.Errorf("got %q, want warning", got)
		}
	})

	t.Run("metadata only is info", func(t *testing.T) {
		diffs := []FieldDifference{
			{Path: "metadata.name", Type: "changed"},
		}
		if got := classifyDriftSeverity(diffs); got != "info" {
			t.Errorf("got %q, want info", got)
		}
	})

	t.Run("critical trumps warning", func(t *testing.T) {
		diffs := []FieldDifference{
			{Path: "metadata.labels.app", Type: "changed"},
			{Path: "spec.template.spec.containers[0].image", Type: "changed"},
		}
		if got := classifyDriftSeverity(diffs); got != "critical" {
			t.Errorf("got %q, want critical", got)
		}
	})
}

// subjectMatchesBinding - crosscluster_handlers.go

func TestSubjectMatchesBinding(t *testing.T) {
	t.Parallel()

	subjects := []rbacv1.Subject{
		{Kind: "User", Name: "alice"},
		{Kind: "Group", Name: "devs"},
		{Kind: "ServiceAccount", Name: "default", Namespace: "kube-system"},
	}

	tests := []struct {
		kind, name, ns string
		want           bool
	}{
		{"User", "alice", "", true},
		{"User", "bob", "", false},
		{"Group", "devs", "", true},
		{"Group", "admins", "", false},
		{"ServiceAccount", "default", "kube-system", true},
		{"ServiceAccount", "default", "other-ns", false},
	}
	for _, tc := range tests {
		got := subjectMatchesBinding(rbacSubject{Kind: tc.kind, Name: tc.name, Namespace: tc.ns}, "", subjects)
		if got != tc.want {
			t.Errorf("subjectMatchesBinding(%q, %q, %q) = %v, want %v",
				tc.kind, tc.name, tc.ns, got, tc.want)
		}
	}

	// Through the groups every user and ServiceAccount is in.
	groups := func(names ...string) []rbacv1.Subject {
		var out []rbacv1.Subject
		for _, n := range names {
			out = append(out, rbacv1.Subject{Kind: "Group", Name: n})
		}
		return out
	}
	sa := rbacSubject{Kind: "ServiceAccount", Name: "app", Namespace: "shop"}
	for _, g := range []string{"system:serviceaccounts", "system:serviceaccounts:shop", "system:authenticated"} {
		if !subjectMatchesBinding(sa, "", groups(g)) {
			t.Errorf("shop/app isn't in %s", g)
		}
	}
	if subjectMatchesBinding(sa, "", groups("system:serviceaccounts:other")) {
		t.Error("shop/app is in system:serviceaccounts:other")
	}
	if !subjectMatchesBinding(sa, "", []rbacv1.Subject{{Kind: "User", Name: "system:serviceaccount:shop:app"}}) {
		t.Error("shop/app isn't the user system:serviceaccount:shop:app")
	}
	if !subjectMatchesBinding(rbacSubject{Kind: "User", Name: "bob"}, "", groups("system:authenticated")) {
		t.Error("bob isn't in system:authenticated")
	}
}

// permissionKey - crosscluster_handlers.go

func TestPermissionKey_SortsDeterministically(t *testing.T) {
	t.Parallel()
	p1 := RBACPermission{
		RoleKind:  "ClusterRole",
		RoleName:  "view",
		APIGroups: []string{"apps", ""},
		Resources: []string{"pods", "deployments"},
		Verbs:     []string{"list", "get"},
	}
	p2 := RBACPermission{
		RoleKind:  "ClusterRole",
		RoleName:  "view",
		APIGroups: []string{"", "apps"},
		Resources: []string{"deployments", "pods"},
		Verbs:     []string{"get", "list"},
	}
	if permissionKey(p1) != permissionKey(p2) {
		t.Errorf("permissionKey should be order-independent: %q != %q", permissionKey(p1), permissionKey(p2))
	}
}

// certSortKey - cert_handlers.go

func TestCertSortKey(t *testing.T) {
	t.Parallel()

	expired := CertInfo{Status: "expired", DaysRemaining: -30}
	expiring := CertInfo{Status: "expiring-soon", DaysRemaining: 15}
	valid := CertInfo{Status: "valid", DaysRemaining: 365}
	parseErr := CertInfo{Status: "parse-error"}

	// Expired should sort lowest (most urgent).
	if certSortKey(expired) >= certSortKey(expiring) {
		t.Error("expired should sort before expiring-soon")
	}
	if certSortKey(expiring) >= certSortKey(valid) {
		t.Error("expiring-soon should sort before valid")
	}
	if certSortKey(valid) >= certSortKey(parseErr) {
		t.Error("valid should sort before parse-error")
	}
}

// keySize - cert_handlers.go

func TestKeySize(t *testing.T) {
	t.Parallel()

	t.Run("RSA", func(t *testing.T) {
		key, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			t.Fatal(err)
		}
		cert := &x509.Certificate{PublicKey: &key.PublicKey}
		if got := keySize(cert); got != 2048 {
			t.Errorf("RSA keySize = %d, want 2048", got)
		}
	})

	t.Run("ECDSA P-256", func(t *testing.T) {
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		cert := &x509.Certificate{PublicKey: &key.PublicKey}
		if got := keySize(cert); got != 256 {
			t.Errorf("ECDSA keySize = %d, want 256", got)
		}
	})

	t.Run("unknown key type", func(t *testing.T) {
		cert := &x509.Certificate{PublicKey: "not-a-key"}
		if got := keySize(cert); got != 0 {
			t.Errorf("unknown keySize = %d, want 0", got)
		}
	})
}

// parseTLSSecret - cert_handlers.go (via exported helper)

func TestCertHandler_parseTLSSecret(t *testing.T) {
	t.Parallel()

	h := &CertHandler{
		logger: zerolog.Nop(),
	}
	now := time.Date(2026, 3, 10, 0, 0, 0, 0, time.UTC)

	t.Run("empty cert PEM", func(t *testing.T) {
		ci := h.parseTLSSecret("my-secret", "default", nil, now)
		if ci.Status != "parse-error" {
			t.Errorf("expected parse-error, got %q", ci.Status)
		}
	})

	t.Run("invalid PEM", func(t *testing.T) {
		ci := h.parseTLSSecret("my-secret", "default", []byte("not-pem"), now)
		if ci.Status != "parse-error" {
			t.Errorf("expected parse-error, got %q", ci.Status)
		}
	})

	t.Run("valid self-signed cert", func(t *testing.T) {
		certPEM := generateSelfSignedCert(t, "test.example.com",
			now.Add(-30*24*time.Hour), now.Add(335*24*time.Hour))
		ci := h.parseTLSSecret("tls-secret", "default", certPEM, now)
		if ci.Status != "valid" {
			t.Errorf("expected valid, got %q", ci.Status)
		}
		if ci.CommonName != "test.example.com" {
			t.Errorf("expected CN test.example.com, got %q", ci.CommonName)
		}
		if ci.DaysRemaining <= 300 {
			t.Errorf("expected ~335 days remaining, got %d", ci.DaysRemaining)
		}
	})

	t.Run("expired cert", func(t *testing.T) {
		certPEM := generateSelfSignedCert(t, "expired.example.com",
			now.Add(-365*24*time.Hour), now.Add(-1*24*time.Hour))
		ci := h.parseTLSSecret("tls-expired", "default", certPEM, now)
		if ci.Status != "expired" {
			t.Errorf("expected expired, got %q", ci.Status)
		}
	})

	t.Run("expiring soon cert", func(t *testing.T) {
		certPEM := generateSelfSignedCert(t, "expiring.example.com",
			now.Add(-300*24*time.Hour), now.Add(15*24*time.Hour))
		ci := h.parseTLSSecret("tls-expiring", "default", certPEM, now)
		if ci.Status != "expiring-soon" {
			t.Errorf("expected expiring-soon, got %q", ci.Status)
		}
	})

	t.Run("not yet valid cert", func(t *testing.T) {
		certPEM := generateSelfSignedCert(t, "future.example.com",
			now.Add(10*24*time.Hour), now.Add(375*24*time.Hour))
		ci := h.parseTLSSecret("tls-future", "default", certPEM, now)
		if ci.Status != "not-yet-valid" {
			t.Errorf("expected not-yet-valid, got %q", ci.Status)
		}
	})
}

// evictOldestLocked - crosscluster_handlers.go

func TestEvictOldestLocked(t *testing.T) {
	t.Parallel()

	m := &userRateLimiterMap{
		limiters: make(map[string]*userLimiterEntry),
	}

	base := time.Now()
	for i := 0; i < 20; i++ {
		m.limiters[fmt.Sprintf("user-%d", i)] = &userLimiterEntry{
			lastUsed: base.Add(time.Duration(i) * time.Minute),
		}
	}

	before := len(m.limiters)
	m.evictOldestLocked()
	after := len(m.limiters)

	// Should evict 10% = 2 entries.
	if before-after != 2 {
		t.Errorf("expected 2 evictions, got %d (before=%d, after=%d)", before-after, before, after)
	}

	// Oldest entries (user-0, user-1) should be gone.
	if _, ok := m.limiters["user-0"]; ok {
		t.Error("user-0 should have been evicted")
	}
	if _, ok := m.limiters["user-1"]; ok {
		t.Error("user-1 should have been evicted")
	}
}

// helpers

func generateSelfSignedCert(t *testing.T, cn string, notBefore, notAfter time.Time) []byte {
	t.Helper()

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	template := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: cn},
		NotBefore:    notBefore,
		NotAfter:     notAfter,
	}

	derBytes, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}

	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: derBytes})
}

// compareSlicesPositional - positional slice diff fallback

func TestCompareSlicesPositional(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name     string
		source   []any
		target   []any
		wantLen  int
		wantType string // expected type of first diff (if any)
	}{
		{"identical slices", []any{"a", "b"}, []any{"a", "b"}, 0, ""},
		{"modified element", []any{"a"}, []any{"b"}, 1, "changed"},
		{"target longer", []any{"a"}, []any{"a", "b"}, 1, "added"},
		{"source longer", []any{"a", "b"}, []any{"a"}, 1, "removed"},
		{"both empty", []any{}, []any{}, 0, ""},
		{"both nil", nil, nil, 0, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			diffs := compareSlicesPositional(tt.source, tt.target, "spec.items")
			if len(diffs) != tt.wantLen {
				t.Fatalf("len = %d, want %d; diffs = %v", len(diffs), tt.wantLen, diffs)
			}
			if tt.wantLen > 0 && diffs[0].Type != tt.wantType {
				t.Errorf("diffs[0].Type = %q, want %q", diffs[0].Type, tt.wantType)
			}
		})
	}
}

// buildDriftSummary - aggregate drift items by severity

func TestBuildDriftSummary(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name          string
		items         []DriftItem
		totalClusters int
		wantCritical  int
		wantWarning   int
		wantInfo      int
		wantResources int
	}{
		{
			name:          "empty",
			items:         nil,
			totalClusters: 3,
			wantResources: 0,
		},
		{
			name: "mixed severities",
			items: []DriftItem{
				{Severity: "critical", Resource: "Deployment", Namespace: "default", Name: "nginx"},
				{Severity: "warning", Resource: "Service", Namespace: "default", Name: "web"},
				{Severity: "info", Resource: "Deployment", Namespace: "default", Name: "nginx"},
			},
			totalClusters: 2,
			wantCritical:  1,
			wantWarning:   1,
			wantInfo:      1,
			wantResources: 2,
		},
		{
			name: "duplicate resources counted once",
			items: []DriftItem{
				{Severity: "critical", Resource: "Deployment", Namespace: "ns", Name: "app"},
				{Severity: "warning", Resource: "Deployment", Namespace: "ns", Name: "app"},
			},
			totalClusters: 1,
			wantCritical:  1,
			wantWarning:   1,
			wantResources: 1,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			s := buildDriftSummary(tt.items, tt.totalClusters)
			if s.Critical != tt.wantCritical {
				t.Errorf("Critical = %d, want %d", s.Critical, tt.wantCritical)
			}
			if s.Warning != tt.wantWarning {
				t.Errorf("Warning = %d, want %d", s.Warning, tt.wantWarning)
			}
			if s.Info != tt.wantInfo {
				t.Errorf("Info = %d, want %d", s.Info, tt.wantInfo)
			}
			if s.TotalResources != tt.wantResources {
				t.Errorf("TotalResources = %d, want %d", s.TotalResources, tt.wantResources)
			}
			if s.TotalClusters != tt.totalClusters {
				t.Errorf("TotalClusters = %d, want %d", s.TotalClusters, tt.totalClusters)
			}
		})
	}
}

// toSet - topology helper

func TestCrossClusterSearch_RejectsTooManyClusters(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	contexts := make([]string, maxCrossClusterSearchClusters+1)
	for i := range contexts {
		contexts[i] = fmt.Sprintf("c%d", i)
	}
	body, _ := json.Marshal(CrossClusterSearchRequest{Query: "web", Contexts: contexts})
	requireStatus(t, apiPost(t, router, "/api/v1/cross-cluster/search", string(body)), http.StatusBadRequest)
}
