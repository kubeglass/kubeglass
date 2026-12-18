// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { dockObject, dockObjectPath, isShellType, sameObject, shellContainer, shellContainers, tabCluster } from "../dock";

describe("dock tabs", () => {
  it("tells shells from logs and YAML", () => {
    expect(["pod-exec", "node-shell", "local-shell", undefined].map((t) => isShellType(t as never))).toEqual([true, true, true, true]);
    expect(["pod-logs", "workload-logs", "yaml-edit"].map((t) => isShellType(t as never))).toEqual([false, false, false]);
  });

  it("addresses an object in the API as the YAML tab does", () => {
    const deployment = dockObject({ kind: "Deployment", resource: "deployments", group: "apps", namespaced: true }, "shop", "web");
    expect(dockObjectPath(deployment)).toBe("/api/v1/namespaces/shop/deployments/web?group=apps");
    expect(dockObjectPath(deployment, "/yaml", { dryRun: "true" })).toBe("/api/v1/namespaces/shop/deployments/web/yaml?dryRun=true&group=apps");
    const node = dockObject({ kind: "Node", resource: "nodes", group: "", namespaced: false }, "ignored", "n 1");
    expect(node.namespace).toBeUndefined();
    expect(dockObjectPath(node)).toBe("/api/v1/cluster/nodes/n%201");
    expect(sameObject(deployment, { ...deployment })).toBe(true);
    expect(sameObject(deployment, { ...deployment, namespace: "dev" })).toBe(false);
  });

  it("keeps a tab on its cluster, k3s's context named default too", () => {
    expect(tabCluster({ clusterContext: "default" }, "prod-eu")).toBe("default");
    expect(tabCluster({ clusterContext: "default" }, "default")).toBeUndefined();
    // Opened before the app knew its cluster: it follows the app.
    expect(tabCluster({ clusterContext: "" }, "prod-eu")).toBeUndefined();
  });
});

describe("shellContainer", () => {
  const pod = (annotation: string | undefined, ...names: string[]) => ({
    metadata: { annotations: (annotation ? { "kubectl.kubernetes.io/default-container": annotation } : {}) as Record<string, string> },
    spec: { containers: names.map((name) => ({ name })) },
    status: { containerStatuses: names.map((name, i) => ({ name, state: i === 0 ? { running: {} } : { waiting: {} } })) },
  });

  it("opens in the annotated default, or the only container, and asks otherwise", () => {
    expect(shellContainer(pod("nginx", "sidecar", "nginx"))).toBe("nginx");
    expect(shellContainer(pod(undefined, "app"))).toBe("app");
    expect(shellContainer(pod(undefined, "app", "helper"))).toBeUndefined();
    // An annotation naming no container counts as none.
    expect(shellContainer(pod("gone", "app", "helper"))).toBeUndefined();
    expect(shellContainer(undefined)).toBeUndefined();
  });

  it("lists the containers with the default marked and whether they run", () => {
    expect(shellContainers(pod("helper", "app", "helper"))).toEqual([
      { name: "app", isDefault: false, running: true },
      { name: "helper", isDefault: true, running: false },
    ]);
  });
});
