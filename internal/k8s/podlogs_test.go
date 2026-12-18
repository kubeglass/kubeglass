// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import "testing"

func TestUnretrievableLogs(t *testing.T) {
	t.Parallel()
	for text, want := range map[string]bool{
		"unable to retrieve container logs for docker://3f2a9c01":                 true,
		"unable to retrieve container logs for containerd://3f2a9c01b2\n":         true,
		"2026-10-06 error: unable to retrieve container logs for docker://3f2a9c": false,
		"unable to retrieve container logs for the app":                           false,
		"": false,
	} {
		if got := UnretrievableLogs(text); got != want {
			t.Errorf("UnretrievableLogs(%q) = %v, want %v", text, got, want)
		}
	}
}
