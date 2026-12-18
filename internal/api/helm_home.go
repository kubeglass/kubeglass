// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"helm.sh/helm/v4/pkg/helmpath"
	"helm.sh/helm/v4/pkg/helmpath/xdg"
)

// UseHelmHomeIn points Helm's cache (chart archives, repository indexes),
// configuration (the repositories file) and data at dir/helm where Helm's
// own places for them can't be written, as in a container whose root
// filesystem is read-only, unless HELM_*_HOME or XDG_*_HOME say where they
// go. A repositories file in Helm's own configuration home, as one mounted
// there from a ConfigMap, keeps that home where it is: moving it would hide
// the file. Call it before Helm's settings are first read. It returns the
// variables it set, with their values, and the repositories file it kept
// Helm's configuration home for, if any.
func UseHelmHomeIn(dir string) (set map[string]string, keptRepos string) {
	homes := []struct {
		env, xdg, sub string
		path          func(...string) string
	}{
		{helmpath.CacheHomeEnvVar, xdg.CacheHomeEnvVar, "cache", helmpath.CachePath},
		{helmpath.ConfigHomeEnvVar, xdg.ConfigHomeEnvVar, "config", helmpath.ConfigPath},
		{helmpath.DataHomeEnvVar, xdg.DataHomeEnvVar, "data", helmpath.DataPath},
	}
	set = map[string]string{}
	for _, h := range homes {
		if os.Getenv(h.env) != "" || os.Getenv(h.xdg) != "" || writableDir(h.path()) {
			continue
		}
		if h.sub == "config" && os.Getenv("HELM_REPOSITORY_CONFIG") == "" {
			if f := helmpath.ConfigPath("repositories.yaml"); isFile(f) {
				keptRepos = f
				continue
			}
		}
		p := filepath.Join(dir, "helm", h.sub)
		if err := os.Setenv(h.env, p); err == nil {
			set[h.env] = p
		}
	}
	return set, keptRepos
}

// isFile reports whether path is a file, or a link to one.
func isFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

// writableDir reports whether dir, or where it would be made, takes new
// files: it tries one in the nearest folder that exists, and removes it.
func writableDir(dir string) bool {
	for {
		info, err := os.Stat(dir)
		if err == nil {
			if !info.IsDir() {
				return false
			}
			f, err := os.CreateTemp(dir, ".kubeglass-write-check-*")
			if err != nil {
				return false
			}
			_ = f.Close()
			_ = os.Remove(f.Name())
			return true
		}
		parent := filepath.Dir(dir)
		if !errors.Is(err, fs.ErrNotExist) || parent == dir {
			return false
		}
		dir = parent
	}
}
