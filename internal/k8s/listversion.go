// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"
)

// ListVersion names exactly what a list held, so a watch opened after it
// can leave out the snapshot of what the browser already has: a
// fingerprint of the objects and their resource versions, and the API
// server's resource version of the list when it came from there (lists
// served from the cache have none). Its string form goes to the browser
// with the list and comes back on the watch's URL.
type ListVersion struct {
	Fingerprint     string
	ResourceVersion string
}

// String is "fingerprint" or "fingerprint:resourceVersion".
func (v ListVersion) String() string {
	if v.Fingerprint == "" {
		return ""
	}
	if v.ResourceVersion == "" {
		return v.Fingerprint
	}
	return v.Fingerprint + ":" + v.ResourceVersion
}

// ParseListVersion reads ListVersion.String. Anything else gives the zero
// ListVersion, which matches no list.
func ParseListVersion(s string) ListVersion {
	fp, rv, _ := strings.Cut(s, ":")
	if len(fp) != fingerprintLen || strings.Trim(fp, "0123456789abcdef") != "" {
		return ListVersion{}
	}
	// Resource versions are opaque, but short and plain.
	if len(rv) > 64 || strings.Trim(rv, "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ._-") != "" {
		return ListVersion{}
	}
	return ListVersion{Fingerprint: fp, ResourceVersion: rv}
}

// fingerprintLen is the length of a fingerprint: 128 bits in hex.
const fingerprintLen = 32

// ListFingerprint collects a list's objects, in any order, for its
// fingerprint.
type ListFingerprint struct {
	entries []string
}

// Add records one object.
func (f *ListFingerprint) Add(uid, resourceVersion string) {
	f.entries = append(f.entries, uid+"\x00"+resourceVersion)
}

// Sum is the fingerprint: the same for the same objects at the same
// versions, whatever order they came in.
func (f *ListFingerprint) Sum() string {
	entries := slices.Clone(f.entries)
	slices.Sort(entries)
	h := sha256.New()
	for _, e := range entries {
		h.Write([]byte(e))
		h.Write([]byte{'\n'})
	}
	return hex.EncodeToString(h.Sum(nil)[:fingerprintLen/2])
}
