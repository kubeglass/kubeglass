// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"strings"
	"testing"
)

// scoreMatch tests

func baseEntry(name string) indexEntry {
	e := indexEntry{kind: "Pod", name: name, namespace: "default"}
	e.searchText = buildSearchText(e)
	return e
}

func TestScoreMatch_ExactMatch(t *testing.T) {
	t.Parallel()
	score := scoreMatch("nginx", baseEntry("nginx"))
	if score < 1.0 {
		t.Errorf("exact match score = %f, want >= 1.0", score)
	}
}

func TestScoreMatch_PrefixMatch(t *testing.T) {
	t.Parallel()
	score := scoreMatch("ngi", baseEntry("nginx"))
	if score < 0.85 || score > 0.99 {
		t.Errorf("prefix match score = %f, want [0.85, 0.99]", score)
	}
}

func TestScoreMatch_SubstringMatch(t *testing.T) {
	t.Parallel()
	score := scoreMatch("gin", baseEntry("nginx"))
	if score < 0.65 || score > 0.79 {
		t.Errorf("substring match score = %f, want [0.65, 0.79]", score)
	}
}

func TestScoreMatch_FuzzyMatch(t *testing.T) {
	t.Parallel()
	score := scoreMatch("ngnx", baseEntry("nginx")) // missing 'i'
	if score < 0.1 || score > 0.45 {
		t.Errorf("fuzzy match score = %f, want [0.1, 0.45]", score)
	}
}

func TestScoreMatch_NoMatch(t *testing.T) {
	t.Parallel()
	score := scoreMatch("zzzzzzz", baseEntry("nginx"))
	if score != 0 {
		t.Errorf("completely unrelated should return 0, got %f", score)
	}
}

func TestScoreMatch_CaseInsensitive(t *testing.T) {
	t.Parallel()
	exact := scoreMatch("nginx", baseEntry("NGINX"))
	if exact < 1.0 {
		t.Errorf("case-insensitive exact match score = %f, want >= 1.0", exact)
	}

	prefix := scoreMatch("ngin", baseEntry("NGINX"))
	if prefix < 0.85 || prefix > 0.99 {
		t.Errorf("case-insensitive prefix match score = %f, want [0.85, 0.99]", prefix)
	}
}

func TestScoreMatch_KindBonus(t *testing.T) {
	t.Parallel()
	entry := baseEntry("my-pod")
	// "pod" is contained in the kind "Pod", so should get kind bonus.
	score := scoreMatch("pod", entry)
	if score < 0.75 {
		t.Errorf("query containing kind should get bonus, score = %f, want >= 0.75", score)
	}
}

func TestScoreMatch_LabelBonus(t *testing.T) {
	t.Parallel()
	e := indexEntry{
		kind:      "Deployment",
		name:      "nginx",
		namespace: "default",
		labels:    map[string]string{"app": "nginx"},
	}
	e.searchText = buildSearchText(e)
	score := scoreMatch("nginx", e)
	if score < 1.0 {
		t.Errorf("query matching label value should score = %f, want >= 1.0", score)
	}
}

func TestScoreMatch_SearchTextMatch(t *testing.T) {
	t.Parallel()
	e := indexEntry{
		kind:      "Pod",
		name:      "myapp",
		namespace: "payments",
	}
	e.searchText = buildSearchText(e, "nginx:1.27")
	score := scoreMatch("payments", e)
	if score < 0.15 || score > 0.35 {
		t.Errorf("searchText only match score = %f, want [0.15, 0.35]", score)
	}
}

func TestScoreMatch_Ordering(t *testing.T) {
	t.Parallel()
	entry := func(name string) indexEntry {
		e := indexEntry{kind: "Pod", name: name, namespace: "default"}
		e.searchText = buildSearchText(e)
		return e
	}

	exact := scoreMatch("nginx", entry("nginx"))
	prefix := scoreMatch("ngin", entry("nginx"))
	substring := scoreMatch("gin", entry("nginx"))
	fuzzy := scoreMatch("ngnx", entry("nginx")) // edit distance 1
	noMatch := scoreMatch("zzzzz", entry("nginx"))

	// Exact > Prefix > Substring > Fuzzy > No match
	if exact <= prefix {
		t.Errorf("exact (%f) should be > prefix (%f)", exact, prefix)
	}
	if prefix <= substring {
		t.Errorf("prefix (%f) should be > substring (%f)", prefix, substring)
	}
	if substring <= fuzzy {
		t.Errorf("substring (%f) should be > fuzzy (%f)", substring, fuzzy)
	}
	if fuzzy <= noMatch {
		t.Errorf("fuzzy (%f) should be > noMatch (%f)", fuzzy, noMatch)
	}
	if noMatch != 0 {
		t.Errorf("noMatch should be 0, got %f", noMatch)
	}
}

// levenshtein tests

func TestLevenshtein(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name string
		a, b string
		want int
	}{
		{name: "identical strings", a: "nginx", b: "nginx", want: 0},
		{name: "empty a", a: "", b: "abc", want: 3},
		{name: "empty b", a: "abc", b: "", want: 3},
		{name: "both empty", a: "", b: "", want: 0},
		{name: "single insertion", a: "ngnx", b: "nginx", want: 1},
		{name: "single deletion", a: "nginx", b: "ngix", want: 1},
		{name: "single substitution", a: "nginx", b: "ngipx", want: 1},
		{name: "two edits", a: "kitten", b: "sitting", want: 3},
		{name: "completely different", a: "abc", b: "xyz", want: 3},
		{name: "symmetric", a: "abc", b: "bca", want: 2},
		{name: "prefix match", a: "pod", b: "podman", want: 3},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := levenshtein(tt.a, tt.b)
			if got != tt.want {
				t.Errorf("levenshtein(%q, %q) = %d, want %d", tt.a, tt.b, got, tt.want)
			}
			// Levenshtein distance is symmetric.
			gotReverse := levenshtein(tt.b, tt.a)
			if gotReverse != tt.want {
				t.Errorf("levenshtein(%q, %q) = %d, want %d (symmetric check)", tt.b, tt.a, gotReverse, tt.want)
			}
		})
	}
}

// buildSearchText tests

func TestBuildSearchText(t *testing.T) {
	t.Parallel()
	entry := indexEntry{
		kind:      "Deployment",
		name:      "MyApp",
		namespace: "Production",
		labels:    map[string]string{"App": "Frontend"},
	}
	text := buildSearchText(entry, "Registry.example.com/Web:1.2")
	// All fields should be lowercased.
	for _, want := range []string{"deployment", "myapp", "production", "app", "frontend", "registry.example.com/web:1.2"} {
		if !strings.Contains(text, want) {
			t.Errorf("buildSearchText should contain %q, got %q", want, text)
		}
	}
}

// Benchmarks

// BenchmarkScoreMatch measures the hot-path relevance scoring function used
// by the search engine for every indexed entry during a query.
func BenchmarkScoreMatch(b *testing.B) {
	entry := indexEntry{
		kind:       "deployment",
		name:       "nginx-frontend-v2",
		namespace:  "production",
		labels:     map[string]string{"app": "nginx", "tier": "frontend"},
		searchText: "deployment nginx-frontend-v2 production app=nginx tier=frontend",
	}
	b.ResetTimer()
	for range b.N {
		scoreMatch("nginx", entry)
	}
}

// BenchmarkScoreMatch_Fuzzy measures scoring with a fuzzy (Levenshtein) match.
func BenchmarkScoreMatch_Fuzzy(b *testing.B) {
	entry := indexEntry{
		kind:       "deployment",
		name:       "nginx-frontend-v2",
		namespace:  "production",
		labels:     map[string]string{"app": "nginx"},
		searchText: "deployment nginx-frontend-v2 production",
	}
	b.ResetTimer()
	for range b.N {
		scoreMatch("ngnix", entry) // intentional typo for fuzzy path
	}
}

// BenchmarkLevenshtein measures the edit distance computation used in fuzzy
// search matching.
func BenchmarkLevenshtein(b *testing.B) {
	for range b.N {
		levenshtein("deployment", "deploymnet")
	}
}

// BenchmarkLevenshtein_Long measures edit distance for longer strings.
func BenchmarkLevenshtein_Long(b *testing.B) {
	a := strings.Repeat("abcdefghij", 5) // 50 chars
	c := strings.Repeat("abcdefghik", 5) // 50 chars, slight diff
	b.ResetTimer()
	for range b.N {
		levenshtein(a, c)
	}
}
