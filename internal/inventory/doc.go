// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package inventory implements fleet-wide cluster inventory scanning.
//
// The Scanner discovers installed software across Kubernetes clusters:
// OLM operators, Helm releases, ArgoCD/Flux applications, CRDs, and ecosystem
// add-ons (Istio, cert-manager, Crossplane, etc.). Each cluster's inventory
// is kept in memory for a few minutes; none is written to disk.
package inventory
