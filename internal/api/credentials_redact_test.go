// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"errors"
	"io/fs"
	"testing"
)

func TestWithoutCredentials(t *testing.T) {
	t.Parallel()
	for in, want := range map[string]string{
		"failed to fetch https://ci:s3cret@charts.example.com/index.yaml : 401 Unauthorized": "failed to fetch https://charts.example.com/index.yaml : 401 Unauthorized",
		`parse "https://ci:s3cret@charts.example.com/a b": invalid character`:                `parse "https://charts.example.com/a b": invalid character`,
		"oci://robot:t0k3n@ghcr.io/me/charts and http://u@h/x":                               "oci://ghcr.io/me/charts and http://h/x",
		"no URL, user@example.com stays":                                                     "no URL, user@example.com stays",
	} {
		if got := withoutCredentials(in); got != want {
			t.Errorf("withoutCredentials(%q) = %q, want %q", in, got, want)
		}
	}
	err := noCredentials(&fs.PathError{Op: "open", Path: "https://a:b@h/x", Err: fs.ErrNotExist})
	if err.Error() != "open https://h/x: file does not exist" || !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("noCredentials = %v, errors.Is %v", err, errors.Is(err, fs.ErrNotExist))
	}
	if noCredentials(nil) != nil {
		t.Error("noCredentials(nil) isn't nil")
	}
}
