// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Upgrade readiness report.
 */
import { DEMO_KUBERNETES_VERSION, envelope } from "./helpers";

/**
 * Upgrade readiness as internal/api/upgrade_handlers.go reports it for the
 * demo cluster: control plane DEMO_KUBERNETES_VERSION (1.36), the three
 * nodes from demo-data.ts, and the storage.k8s.io v1beta1 version the
 * cluster still serves for VolumeAttributesClass (deprecated in 1.34,
 * removed in 1.37, the target), which nothing has requested. The newest
 * release is the one the server's k8s.io/api module comes from (1.37 for
 * v0.37, latestKnownMinor), not the newest Kubernetes has published: the
 * demo shows what this build would say. That is a minor ahead, so the
 * control plane check warns. Nothing blocks the upgrade; one thing is worth
 * a look.
 */
function demoUpgradeReadiness() {
  const latest = "1.37";
  const target = "1.37";
  const node = (name: string) => ({
    name, kubeletVersion: DEMO_KUBERNETES_VERSION, osImage: "Ubuntu 24.04.2 LTS", arch: "amd64",
    containerRuntime: "containerd://2.0.1", skew: 0, skewOK: true, skewOKAfterUpgrade: true,
  });
  const nodes = [node("node-1.us-east-1a"), node("node-2.us-east-1b"), node("node-3.us-east-1c")];
  const deprecatedApis = [{
    group: "storage.k8s.io", version: "v1beta1", resource: "volumeattributesclasses", kind: "VolumeAttributesClass", preferredVersion: "v1",
    deprecatedIn: "1.34", removedIn: "1.37", replacement: "storage.k8s.io/v1 VolumeAttributesClass", removedByTarget: true, requested: false,
  }];
  const removed = "volumeattributesclasses.v1beta1.storage.k8s.io";
  return {
    controlPlaneVersion: DEMO_KUBERNETES_VERSION,
    latestStable: latest,
    upgradeAvailable: true,
    targetVersion: target,
    usageKnown: true,
    nodes,
    deprecatedApis,
    checks: [
      {
        id: "cp-version", title: "Control plane version", status: "warn", detail: `Running ${DEMO_KUBERNETES_VERSION}. Stable ${latest} is out; consider upgrading.`,
        detailParts: [{ code: "cp-behind", params: { version: DEMO_KUBERNETES_VERSION, latest } }],
      },
      {
        id: "node-skew", title: "Node version skew", status: "pass", detail: `All ${nodes.length} nodes stay within the supported 3-minor-version skew after the upgrade to ${target}.`,
        detailParts: [{ code: "skew-ok", params: { count: String(nodes.length), max: "3", target } }],
      },
      {
        id: "deprecated-apis", title: "Deprecated API versions", status: "pass",
        detail: `${target} stops serving ${removed}, but nothing has requested them since the API server started.`,
        detailParts: [{ code: "apis-removed-unused", params: { target, names: removed, more: "0" } }],
      },
      { id: "etcd-backup", title: "etcd backup", status: "info", detail: "Ensure a recent etcd snapshot exists before starting the upgrade." },
      { id: "pdb-review", title: "PodDisruptionBudget review", status: "info", detail: "Review PDBs to ensure workloads can tolerate rolling node upgrades." },
    ],
  };
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/upgrade/readiness", () => envelope(demoUpgradeReadiness())],
];
