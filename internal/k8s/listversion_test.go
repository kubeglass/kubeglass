// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"strings"
	"testing"
)

func TestListFingerprint(t *testing.T) {
	t.Parallel()
	sum := func(pairs ...string) string {
		var f ListFingerprint
		for i := 0; i < len(pairs); i += 2 {
			f.Add(pairs[i], pairs[i+1])
		}
		return f.Sum()
	}
	a := sum("u1", "10", "u2", "11")
	if a != sum("u2", "11", "u1", "10") {
		t.Error("the order of the objects changed the fingerprint")
	}
	for name, other := range map[string]string{
		"a newer version": sum("u1", "10", "u2", "12"),
		"one object less": sum("u1", "10"),
		"one object more": sum("u1", "10", "u2", "11", "u3", "13"),
		"no objects":      sum(),
	} {
		if other == a {
			t.Errorf("%s has the same fingerprint", name)
		}
	}
	if len(a) != fingerprintLen {
		t.Errorf("fingerprint %q is %d characters, want %d", a, len(a), fingerprintLen)
	}
}

func TestListVersion_RoundTrip(t *testing.T) {
	t.Parallel()
	var f ListFingerprint
	f.Add("u1", "10")
	fp := f.Sum()
	for _, v := range []ListVersion{{Fingerprint: fp}, {Fingerprint: fp, ResourceVersion: "4711"}} {
		if got := ParseListVersion(v.String()); got != v {
			t.Errorf("ParseListVersion(%q) = %+v, want %+v", v.String(), got, v)
		}
	}
	for _, bad := range []string{"", "nothex", fp[:10], "Z" + fp[1:], ":4711", fp + ":47&11", fp + ":" + strings.Repeat("1", 65)} {
		if got := ParseListVersion(bad); got != (ListVersion{}) {
			t.Errorf("ParseListVersion(%q) = %+v, want nothing", bad, got)
		}
	}
	if (ListVersion{}).String() != "" || (ListVersion{ResourceVersion: "1"}).String() != "" {
		t.Error("a version without a fingerprint has a string form")
	}
}
