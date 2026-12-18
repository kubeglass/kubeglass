// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * How a list offers Create. Primary on the kinds people write by hand;
 * a plain button on those the cluster or a controller usually makes and
 * people add now and then (a PersistentVolume for a static disk, Endpoints
 * for a Service without a selector); none on those only the cluster
 * makes, whose list is for reading (Events, EndpointSlices, Leases,
 * Nodes, which their kubelets register). The Create dialog (n, or the
 * palette) still writes any kind.
 */
import type { KindDef } from "./types";

export type CreateEmphasis = "primary" | "secondary" | "none";

/** Made by the cluster, its kubelets or controllers, never by hand; by resource.group. */
const MADE_BY_THE_CLUSTER = new Set([
  "events", "nodes", "componentstatuses", "endpointslices.discovery.k8s.io", "controllerrevisions.apps", "leases.coordination.k8s.io",
  "csinodes.storage.k8s.io", "volumeattachments.storage.k8s.io", "csistoragecapacities.storage.k8s.io",
  "certificaterequests.cert-manager.io", "orders.acme.cert-manager.io", "challenges.acme.cert-manager.io",
  "policyreports.wgpolicyk8s.io", "clusterpolicyreports.wgpolicyk8s.io",
  "verticalpodautoscalercheckpoints.autoscaling.k8s.io",
]);

/** Usually made for you (by a Deployment, a provisioner, an operator's chart), now and then by hand. */
const MOSTLY_MADE_FOR_YOU = new Set([
  "replicasets.apps", "endpoints", "persistentvolumes", "certificatesigningrequests.certificates.k8s.io",
  "apiservices.apiregistration.k8s.io", "customresourcedefinitions.apiextensions.k8s.io",
  "mutatingwebhookconfigurations.admissionregistration.k8s.io", "validatingwebhookconfigurations.admissionregistration.k8s.io",
  "csidrivers.storage.k8s.io", "volumesnapshotcontents.snapshot.storage.k8s.io",
]);

export function createEmphasis(kind: Pick<KindDef, "resource" | "group" | "creatable">): CreateEmphasis {
  const key = kind.group ? `${kind.resource}.${kind.group}` : kind.resource;
  if (!kind.creatable || MADE_BY_THE_CLUSTER.has(key)) return "none";
  return MOSTLY_MADE_FOR_YOU.has(key) ? "secondary" : "primary";
}
