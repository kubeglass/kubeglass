// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package auth

import (
	"slices"
	"testing"
)

func TestReservedUser(t *testing.T) {
	t.Parallel()
	for name, want := range map[string]bool{
		"local-user": true, "system:admin": true, "system:serviceaccount:default:x": true,
		"jane": false, "local-user2": false, "oidc:system:jane": false, "": false,
	} {
		if got := ReservedUser(name); got != want {
			t.Errorf("ReservedUser(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestSplitReservedGroups(t *testing.T) {
	t.Parallel()
	kept, dropped := SplitReservedGroups([]string{"devs", "system:masters", "oidc:system:x", "system:authenticated"})
	if !slices.Equal(kept, []string{"devs", "oidc:system:x"}) || !slices.Equal(dropped, []string{"system:masters", "system:authenticated"}) {
		t.Errorf("kept %q, dropped %q", kept, dropped)
	}
}

// A name with a NUL could pass for another identity in KubeGlass's cache
// keys, which join names with NUL; a token that has one is refused.
func TestIdentity_RefusesNamesWithNUL(t *testing.T) {
	t.Parallel()
	v := &OIDCValidator{config: OIDCConfig{UserClaim: "email", GroupsClaim: "groups"}}
	if _, err := v.identity(map[string]any{"email": "jane@example.com", "groups": []any{"devs"}}); err != nil {
		t.Fatalf("a plain identity was refused: %v", err)
	}
	for _, claims := range []map[string]any{
		{"email": "jane@example.com\x00admins"},
		{"email": "jane@example.com", "groups": []any{"devs\x00admins"}},
	} {
		if c, err := v.identity(claims); err == nil {
			t.Errorf("claims %q were taken as %q in %q", claims, c.Subject, c.Groups)
		}
	}
}
