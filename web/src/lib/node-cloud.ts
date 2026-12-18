// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Where a node runs, read from its provider ID and the well-known labels
 * cloud providers, Karpenter and the managed services put on nodes.
 */

interface NodeCloud {
  /** e.g. "AWS", "Google Cloud", "Azure"; the provider ID's scheme when unknown. */
  provider?: string;
  /** The provider's ID for the machine, e.g. "i-0abc…". */
  instanceId?: string;
  region?: string;
  zone?: string;
  instanceType?: string;
  /** Node group, node pool or agent pool. */
  pool?: string;
  /** "spot" (including preemptible) or "on-demand", when a label says. */
  capacityType?: "spot" | "on-demand";
}

const PROVIDERS: Record<string, string> = {
  aws: "AWS",
  gce: "Google Cloud",
  azure: "Azure",
  digitalocean: "DigitalOcean",
  linode: "Akamai (Linode)",
  hcloud: "Hetzner Cloud",
  oci: "Oracle Cloud",
  ibm: "IBM Cloud",
  openstack: "OpenStack",
  vsphere: "vSphere",
  kind: "kind",
  k3s: "k3s",
};

const POOL_LABELS = [
  "eks.amazonaws.com/nodegroup",
  "alpha.eksctl.io/nodegroup-name",
  "karpenter.sh/nodepool",
  "cloud.google.com/gke-nodepool",
  "kubernetes.azure.com/agentpool",
  "agentpool",
  "doks.digitalocean.com/node-pool",
  "node.kubernetes.io/pool",
];

function first(labels: Record<string, string>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = labels[k];
    if (v) return v;
  }
  return undefined;
}

function capacityType(labels: Record<string, string>): NodeCloud["capacityType"] {
  const karpenter = labels["karpenter.sh/capacity-type"];
  if (karpenter) return karpenter === "spot" ? "spot" : "on-demand";
  const eks = labels["eks.amazonaws.com/capacityType"];
  if (eks) return eks === "SPOT" ? "spot" : "on-demand";
  if (labels["cloud.google.com/gke-spot"] === "true" || labels["cloud.google.com/gke-preemptible"] === "true") return "spot";
  const azure = labels["kubernetes.azure.com/scalesetpriority"];
  if (azure) return azure === "spot" ? "spot" : "on-demand";
  return undefined;
}

export function nodeCloud(node: { metadata?: { labels?: Record<string, string> }; spec?: { providerID?: string } }): NodeCloud {
  const labels = node.metadata?.labels ?? {};
  const providerID = node.spec?.providerID ?? "";
  const scheme = providerID.includes("://") ? providerID.slice(0, providerID.indexOf("://")) : "";
  const instanceId = providerID ? providerID.split("/").filter(Boolean).pop() : undefined;
  return {
    provider: scheme ? (PROVIDERS[scheme] ?? scheme) : undefined,
    instanceId: instanceId && instanceId !== `${scheme}:` ? instanceId : undefined,
    region: first(labels, ["topology.kubernetes.io/region", "failure-domain.beta.kubernetes.io/region"]),
    zone: first(labels, ["topology.kubernetes.io/zone", "failure-domain.beta.kubernetes.io/zone"]),
    instanceType: first(labels, ["node.kubernetes.io/instance-type", "beta.kubernetes.io/instance-type"]),
    pool: first(labels, POOL_LABELS),
    capacityType: capacityType(labels),
  };
}
