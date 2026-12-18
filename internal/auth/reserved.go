// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package auth

import "strings"

// LocalUser is the identity of every request in local auth mode. KubeGlass
// serves it with its own clients instead of impersonating anyone, so no
// signed-in identity may have this name.
const LocalUser = "local-user"

// ReservedUser reports whether name must not come from an identity
// provider or a sign-in proxy: Kubernetes reserves the "system:" prefix
// for its own users and ServiceAccounts, and "local-user" is KubeGlass's
// own identity.
func ReservedUser(name string) bool {
	return strings.HasPrefix(name, "system:") || name == LocalUser
}

// HasNUL reports whether any of names holds a NUL character. KubeGlass
// joins user and group names with NUL in the keys of what it caches per
// identity, so such a name could pass for another identity; it is never
// taken as one.
func HasNUL(names ...string) bool {
	for _, n := range names {
		if strings.ContainsRune(n, 0) {
			return true
		}
	}
	return false
}

// SplitReservedGroups returns groups without the ones Kubernetes reserves
// (prefix "system:", such as system:masters), and the ones it left out.
// Kubernetes adds system:authenticated to every impersonated user itself.
func SplitReservedGroups(groups []string) (kept, dropped []string) {
	for _, g := range groups {
		if strings.HasPrefix(g, "system:") {
			dropped = append(dropped, g)
			continue
		}
		kept = append(kept, g)
	}
	return kept, dropped
}
