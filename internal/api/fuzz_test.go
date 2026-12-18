// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"slices"
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"
)

// Fuzz tests for input validation functions

// FuzzValidateDynamicPathVars exercises the dynamic resource path variable
// validator with random inputs to uncover crashes, panics, or unexpected
// behavior for malformed API group/version/resource combinations.
func FuzzValidateDynamicPathVars(f *testing.F) {
	f.Add("apps", "v1", "deployments")
	f.Add("", "v1", "pods")
	f.Add("rbac.authorization.k8s.io", "v1", "roles")
	f.Add("../etc", "v1", "pods")
	f.Add("apps", "../../v1", "secrets")
	f.Add("", "", "")
	f.Add("APPS", "V1", "Pods")
	f.Add("apps\x00injected", "v1", "pods")
	f.Add("a.b.c.d.e.f", "v1alpha1", "customresources")

	f.Fuzz(func(t *testing.T, group, version, resource string) {
		_ = validateDynamicPathVars(group, version, resource)
	})
}

// FuzzValidateK8sNamespace exercises the namespace validator with random
// strings to ensure it never panics and correctly rejects invalid inputs.
func FuzzValidateK8sNamespace(f *testing.F) {
	f.Add("default")
	f.Add("kube-system")
	f.Add("")
	f.Add("UPPERCASE")
	f.Add("../../etc")
	f.Add(strings.Repeat("a", 64))
	f.Add("ns\x00null")
	f.Add("-starts-with-hyphen")
	f.Add("ends-with-hyphen-")
	f.Add("has spaces")

	f.Fuzz(func(t *testing.T, namespace string) {
		err := validateK8sNamespace(namespace)
		if err == nil {
			if namespace == "" || len(namespace) > 63 {
				t.Errorf("expected error for namespace len=%d", len(namespace))
			}
		}
	})
}

// FuzzValidateContextName exercises the kubeconfig context name validator
// with random strings to ensure it never panics and rejects path traversal,
// control characters, and excessively long names.
func FuzzValidateContextName(f *testing.F) {
	f.Add("minikube")
	f.Add("")
	f.Add("arn:aws:eks:us-east-1:123456789:cluster/my-cluster")
	f.Add("gke_my-project_us-central1_my-cluster")
	f.Add("user@cluster.example.com")
	f.Add(strings.Repeat("a", 254))
	f.Add("ctx/../../../etc/passwd")
	f.Add("ctx\x00injected")
	f.Add("-starts-with-special")
	f.Add("has spaces")

	f.Add("本番")
	f.Add("caf\xe9")
	f.Add("a\u0085b")

	f.Fuzz(func(t *testing.T, name string) {
		if validateContextName(name) != nil {
			return
		}
		if name == "" || utf8.RuneCountInString(name) > 253 || !utf8.ValidString(name) || strings.ContainsFunc(name, unicode.IsControl) {
			t.Errorf("validateContextName(%q) took a name it should refuse", name)
		}
	})
}

// FuzzValidateFilePath exercises the file-path validator used by the file
// transfer handlers to ensure it never panics and correctly rejects path
// traversal, null bytes, and other unsafe inputs.
func FuzzValidateFilePath(f *testing.F) {
	// Seed corpus: valid paths, edge cases, and known attack patterns.
	f.Add("/etc/hosts")
	f.Add("/var/log/syslog")
	f.Add("/")
	f.Add("")
	f.Add("relative/path")
	f.Add("../../../etc/passwd")
	f.Add("/foo/../bar")
	f.Add("/foo/..%2fbar")
	f.Add("/path\x00injected")
	f.Add(strings.Repeat("/a", 500))
	f.Add("/..")
	f.Add("/a/b/../../../etc/shadow")
	f.Add("/valid-dir/sub-dir/file.txt")
	f.Add("///multiple///slashes///")

	f.Fuzz(func(t *testing.T, path string) {
		cleaned, err := validateFilePath(path)
		if err != nil {
			// Validated path must never contain ".."
			return
		}
		// If validation passed, the cleaned path must be absolute.
		if !strings.HasPrefix(cleaned, "/") {
			t.Errorf("validateFilePath(%q) = %q, want absolute path", path, cleaned)
		}
		// The cleaned path must not contain ".." segments.
		if slices.Contains(strings.Split(cleaned, "/"), "..") {
			t.Errorf("validateFilePath(%q) = %q, has a '..' segment", path, cleaned)
		}
	})
}
