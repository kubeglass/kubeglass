// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import "time"

// AlertRecord is an alert the drift engine raises. The alert manager sends
// it to the notification channels; it is not stored.
type AlertRecord struct {
	ID string `json:"id"`

	// Timestamp is when the alert was created.
	Timestamp time.Time `json:"timestamp"`

	Severity string `json:"severity"`

	// Type is the alert type, e.g. "drift".
	Type string `json:"type"`

	// Title is a short human-readable summary of the alert.
	Title string `json:"title"`

	// Message is a detailed description of the alert.
	Message string `json:"message"`

	// PolicyRef is the optional ID of the DriftPolicy that generated this alert.
	PolicyRef string `json:"policyRef,omitempty"`

	// Clusters lists the cluster contexts involved in this alert.
	Clusters []string `json:"clusters,omitempty"`

	// Resource identifies the specific resource (GVR + name) if applicable.
	Resource string `json:"resource,omitempty"`
}
