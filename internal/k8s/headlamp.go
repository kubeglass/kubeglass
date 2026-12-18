// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"encoding/json"
	"strings"
	"unicode"

	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd/api"
)

// headlampExtension is the context extension in which Headlamp keeps the
// name its user gave a cluster:
//
//	contexts:
//	- name: arn:aws:eks:eu-west-1:123456789012:cluster/shop
//	  context:
//	    extensions:
//	    - name: headlamp_info
//	      extension:
//	        customName: shop
const headlampExtension = "headlamp_info"

// maxDisplayName is the longest cluster name KubeGlass shows, in runes.
const maxDisplayName = 100

// KubeconfigDisplayName returns the name the kubeconfig gives the context
// through Headlamp's extension, or "" when it gives none. KubeGlass shows
// that name until the user picks one of their own.
func KubeconfigDisplayName(ctx *api.Context) string {
	if ctx == nil {
		return ""
	}
	ext := ctx.Extensions[headlampExtension]
	if ext == nil {
		return ""
	}
	var raw []byte
	if u, ok := ext.(*runtime.Unknown); ok {
		raw = u.Raw
	} else {
		var err error
		if raw, err = json.Marshal(ext); err != nil {
			return ""
		}
	}
	var info struct {
		CustomName string `json:"customName"`
	}
	if err := json.Unmarshal(raw, &info); err != nil {
		return ""
	}
	return CleanDisplayName(info.CustomName)
}

// CleanDisplayName trims a cluster name from outside KubeGlass and drops
// what can't be shown on one line: control characters and anything past
// maxDisplayName runes.
func CleanDisplayName(name string) string {
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, strings.TrimSpace(name))
	if runes := []rune(name); len(runes) > maxDisplayName {
		name = strings.TrimSpace(string(runes[:maxDisplayName]))
	}
	return name
}
