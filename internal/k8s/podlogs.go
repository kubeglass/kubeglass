// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"regexp"
	"strings"
)

// unretrievableLogs is what the kubelet sends in place of a container's
// log when the runtime no longer has it, as after a node restart or once
// the container was removed: "unable to retrieve container logs for
// containerd://3f2a…".
var unretrievableLogs = regexp.MustCompile(`^unable to retrieve container logs for [a-z0-9-]+://[0-9a-f]+$`)

// UnretrievableLogs reports whether text, a log or its first line, is the
// kubelet's note that the container's log is gone rather than anything the
// container wrote.
func UnretrievableLogs(text string) bool {
	return unretrievableLogs.MatchString(strings.TrimSpace(text))
}
