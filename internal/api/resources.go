// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Core resource CRUD endpoints.

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/api/validate/content"

	"github.com/kubeglass/kubeglass/internal/util"
)

// Input validation for resource path variables

// validateResourceName checks that a Kubernetes resource name conforms to DNS
// subdomain naming rules (RFC 1123) using the shared util.ValidateK8sName
// function. An empty name is treated as an error (unlike ValidateK8sName which
// allows empty for optional fields). Names must be at most 253 characters.
func validateResourceName(name string) error {
	if name == "" {
		return fmt.Errorf("resource name must not be empty")
	}
	if len(name) > 253 {
		return fmt.Errorf("resource name must be at most 253 characters, got %d", len(name))
	}
	return util.ValidateK8sName(name, "resource name")
}

// validateObjectName checks the name of an object the generic routes
// (resourceRef, labels and annotations, events of an object) pass on to the
// API server, by the rules it has for a name in a request path: not empty,
// not "." or "..", and no "/" or "%", which would change the path. Most
// kinds take only DNS subdomain names, but RBAC objects take any of these,
// and a stock cluster has many with colons (system:aggregate-to-edit,
// system::leader-locking-kube-controller-manager); the API server applies
// a kind's own rule when an object is created. At most 253 bytes, as for
// every name.
func validateObjectName(name string) error {
	if name == "" {
		return fmt.Errorf("resource name must not be empty")
	}
	if len(name) > 253 {
		return fmt.Errorf("resource name must be at most 253 characters, got %d", len(name))
	}
	if msgs := content.IsPathSegmentName(name); len(msgs) > 0 {
		return fmt.Errorf("resource name %q is invalid: %s", name, strings.Join(msgs, ", "))
	}
	return nil
}

// Namespace validation (shared across all handlers)

// k8sNamespaceRegex validates Kubernetes namespace names:
// lowercase alphanumeric and hyphens, max 63 characters.
var k8sNamespaceRegex = regexp.MustCompile(`^[a-z0-9]([a-z0-9\-]*[a-z0-9])?$`)

// validateK8sNamespace checks that a namespace name matches Kubernetes naming rules.
// Returns an error if the namespace is invalid.
func validateK8sNamespace(namespace string) error {
	if namespace == "" {
		return fmt.Errorf("namespace must not be empty")
	}
	if len(namespace) > 63 {
		return fmt.Errorf("namespace must be at most 63 characters, got %d", len(namespace))
	}
	if !k8sNamespaceRegex.MatchString(namespace) {
		return fmt.Errorf("namespace %q is invalid: must consist of lowercase alphanumeric characters or hyphens", namespace)
	}
	return nil
}

// parseInt64 is a convenience wrapper for strconv.ParseInt with base 10.
func parseInt64(s string) (int64, error) {
	return strconv.ParseInt(s, 10, 64)
}
