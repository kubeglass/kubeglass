// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import (
	"fmt"
	"regexp"
	"strconv"
)

// k8sNameRegex validates Kubernetes object names per RFC 1123 DNS subdomain rules:
// lowercase alphanumeric characters, hyphens, or dots. Must start and end with
// an alphanumeric character. Maximum 253 characters.
var k8sNameRegex = regexp.MustCompile(`^[a-z0-9]([a-z0-9\-\.]*[a-z0-9])?$`)

// ValidateK8sName checks that a Kubernetes resource name conforms to DNS-1123
// subdomain rules (RFC 1123): lowercase alphanumeric with hyphens and dots,
// max 253 characters, must start and end with an alphanumeric character.
//
// The label parameter is used in error messages to identify what kind of name
// is being validated (e.g. "namespace", "pod", "resource name").
//
// An empty value is considered valid - callers that require a non-empty value
// should check for that separately.
func ValidateK8sName(value, label string) error {
	if value == "" {
		return nil // empty is handled separately by callers
	}
	if len(value) > 253 {
		return fmt.Errorf("%s must be at most 253 characters, got %d", label, len(value))
	}
	if !k8sNameRegex.MatchString(value) {
		return fmt.Errorf("%s %q is invalid: must consist of lowercase alphanumeric characters, hyphens, or dots, and start/end with alphanumeric", label, value)
	}
	return nil
}

// ValidatePort checks that port is a valid TCP/UDP port number in the range
// [1, 65535]. Returns an error describing the violation if port is out of range.
func ValidatePort(port int) error {
	if port < 1 || port > 65535 {
		return fmt.Errorf("port %d is out of range: must be between 1 and 65535", port)
	}
	return nil
}

// idRegex validates opaque identifier strings used as store keys (snapshot IDs,
// alert IDs, drift policy IDs, workspace IDs). Allows alphanumeric characters,
// hyphens, underscores, and dots. Maximum 256 characters.
var idRegex = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$`)

// ValidateID checks that an identifier string is safe for use as a store key.
// It rejects empty strings, strings exceeding 256 characters, and strings
// containing characters outside the allowed set. This prevents injection
// through ID parameters in REST endpoints.
func ValidateID(value, label string) error {
	if value == "" {
		return fmt.Errorf("%s must not be empty", label)
	}
	if len(value) > 256 {
		return fmt.Errorf("%s must be at most 256 characters, got %d", label, len(value))
	}
	if !idRegex.MatchString(value) {
		return fmt.Errorf("%s %q is invalid: must be alphanumeric with hyphens, underscores, or dots", label, value)
	}
	return nil
}

// ParseIntRange parses a string as an integer and validates that it falls
// within the inclusive range [min, max]. Returns the parsed value and nil on
// success, or zero and an error describing the violation on failure.
func ParseIntRange(s, label string, min, max int) (int, error) {
	n, err := strconv.Atoi(s)
	if err != nil {
		return 0, fmt.Errorf("%s %q is not a valid integer", label, s)
	}
	if n < min || n > max {
		return 0, fmt.Errorf("%s must be between %d and %d, got %d", label, min, max, n)
	}
	return n, nil
}
