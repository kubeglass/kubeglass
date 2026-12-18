// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { usedBy, type UsedByPod, type UsedByWorkload } from "@/lib/used-by";

const deploymentPod = (name: string, spec: UsedByPod["spec"], labels: Record<string, string> = {}): UsedByPod => ({
  metadata: {
    name: `web-6c9f7d8b5-${name}`,
    namespace: "shop",
    labels: { ...labels, "pod-template-hash": "6c9f7d8b5" },
    ownerReferences: [{ kind: "ReplicaSet", name: "web-6c9f7d8b5", controller: true }],
  },
  spec,
});

describe("usedBy", () => {
  const config = { volumes: [{ configMap: { name: "settings" } }], containers: [{ envFrom: [{ secretRef: { name: "db" } }] }] };
  const pods: UsedByPod[] = [
    deploymentPod("aaaaa", config, { app: "web" }),
    deploymentPod("bbbbb", config, { app: "web" }),
    {
      metadata: { name: "job-1", namespace: "shop", ownerReferences: [{ kind: "Job", name: "migrate", controller: true }] },
      spec: {
        serviceAccountName: "migrator",
        imagePullSecrets: [{ name: "registry" }],
        volumes: [{ persistentVolumeClaim: { claimName: "data" } }, { projected: { sources: [{ configMap: { name: "kube-root-ca.crt" } }] } }],
        containers: [{ env: [{ valueFrom: { secretKeyRef: { name: "db" } } }] }],
      },
    },
    { metadata: { name: "other-ns", namespace: "blog" }, spec: { volumes: [{ configMap: { name: "settings" } }] } },
  ];

  it("groups pods under their workload and says how they refer to the target", () => {
    expect(usedBy({ kind: "ConfigMap", name: "settings", namespace: "shop" }, pods)).toEqual([
      { kind: "Deployment", name: "web", namespace: "shop", via: ["volume"], pods: 2 },
    ]);
    expect(usedBy({ kind: "Secret", name: "db", namespace: "shop" }, pods).map((e) => [e.kind, e.name, e.via])).toEqual([
      ["Deployment", "web", ["envFrom"]],
      ["Job", "migrate", ["env"]],
    ]);
  });

  it("finds projected volumes, claims, pull secrets and service accounts", () => {
    expect(usedBy({ kind: "ConfigMap", name: "kube-root-ca.crt", namespace: "shop" }, pods)[0]?.name).toBe("migrate");
    expect(usedBy({ kind: "PersistentVolumeClaim", name: "data", namespace: "shop" }, pods)[0]?.via).toEqual(["volume"]);
    expect(usedBy({ kind: "Secret", name: "registry", namespace: "shop" }, pods)[0]?.via).toEqual(["imagePullSecret"]);
    expect(usedBy({ kind: "ServiceAccount", name: "migrator", namespace: "shop" }, pods)[0]?.name).toBe("migrate");
    // Pods without a serviceAccountName run as "default".
    expect(usedBy({ kind: "ServiceAccount", name: "default", namespace: "shop" }, pods)[0]).toMatchObject({ name: "web", pods: 2 });
  });

  it("lists the pods a Service selects and the Ingresses that route to it", () => {
    const ingresses = [{ metadata: { name: "public", namespace: "shop" }, spec: { rules: [{ http: { paths: [{ backend: { service: { name: "web" } } }] } }], tls: [{ secretName: "web-tls" }] } }];
    expect(usedBy({ kind: "Service", name: "web", namespace: "shop", selector: { app: "web" } }, pods, ingresses).map((e) => [e.kind, e.via])).toEqual([
      ["Deployment", ["selector"]],
      ["Ingress", ["backend"]],
    ]);
    expect(usedBy({ kind: "Secret", name: "web-tls", namespace: "shop" }, pods, ingresses)).toEqual([
      { kind: "Ingress", name: "public", namespace: "shop", via: ["tls"], pods: 0 },
    ]);
    // A Service without a selector selects nothing.
    expect(usedBy({ kind: "Service", name: "ext", namespace: "shop", selector: {} }, pods)).toEqual([]);
  });

  describe("workload templates", () => {
    const tpl = (spec: UsedByPod["spec"], labels: Record<string, string> = {}) => ({ metadata: { labels }, spec });
    const workloads: UsedByWorkload[] = [
      // Scaled to 0: no pod runs, its template still reads the ConfigMap.
      { kind: "Deployment", metadata: { name: "worker", namespace: "shop" }, spec: { template: tpl({ containers: [{ envFrom: [{ configMapRef: { name: "settings" } }] }] }, { app: "worker" }) } },
      // Its pods run (web-6c9f7d8b5-*): one entry, the template's and the pods' together.
      { kind: "Deployment", metadata: { name: "web", namespace: "shop" }, spec: { template: tpl(config, { app: "web" }) } },
      { kind: "CronJob", metadata: { name: "nightly", namespace: "shop" }, spec: { jobTemplate: { spec: { template: tpl({ serviceAccountName: "backup", imagePullSecrets: [{ name: "registry" }], volumes: [{ projected: { sources: [{ secret: { name: "db" } }] } }] }) } } } },
      { kind: "Job", metadata: { name: "nightly-2900", namespace: "shop", ownerReferences: [{ kind: "CronJob", name: "nightly", controller: true }] }, spec: { template: tpl({ serviceAccountName: "backup" }) } },
      { kind: "StatefulSet", metadata: { name: "db", namespace: "shop" }, spec: { template: tpl({}), volumeClaimTemplates: [{ metadata: { name: "data" } }] } },
      { kind: "DaemonSet", metadata: { name: "agent", namespace: "blog" }, spec: { template: tpl({ volumes: [{ configMap: { name: "settings" } }] }) } },
    ];
    const cronPod: UsedByPod = { metadata: { name: "nightly-2900-x", namespace: "shop", ownerReferences: [{ kind: "Job", name: "nightly-2900", controller: true }] }, spec: { serviceAccountName: "backup" } };

    it("count a workload that runs no pods, and merge one that does with its pods", () => {
      expect(usedBy({ kind: "ConfigMap", name: "settings", namespace: "shop" }, pods, [], workloads)).toEqual([
        { kind: "Deployment", name: "web", namespace: "shop", via: ["volume"], pods: 2, template: true },
        { kind: "Deployment", name: "worker", namespace: "shop", via: ["envFrom"], pods: 0, template: true, idle: true },
      ]);
    });

    it("don't call a workload idle while its pods from before the template run", () => {
      // kubectl rollout pause, then set env --from=configmap/flags: web's old pods run without it.
      const paused: UsedByWorkload[] = [{ kind: "Deployment", metadata: { name: "web", namespace: "shop" }, spec: { template: tpl({ containers: [{ envFrom: [{ configMapRef: { name: "flags" } }] }] }, { app: "web" }) } }];
      expect(usedBy({ kind: "ConfigMap", name: "flags", namespace: "shop" }, pods, [], paused)).toEqual([
        { kind: "Deployment", name: "web", namespace: "shop", via: ["envFrom"], pods: 0, template: true },
      ]);
    });

    it("read a CronJob's job template, and count its Jobs and their pods as the CronJob", () => {
      expect(usedBy({ kind: "ServiceAccount", name: "backup", namespace: "shop" }, [...pods, cronPod], [], workloads)).toEqual([
        { kind: "CronJob", name: "nightly", namespace: "shop", via: ["serviceAccount"], pods: 1, template: true },
      ]);
      expect(usedBy({ kind: "Secret", name: "registry", namespace: "shop" }, [], [], workloads).map((e) => [e.kind, e.name, e.via])).toEqual([["CronJob", "nightly", ["imagePullSecret"]]]);
      expect(usedBy({ kind: "Secret", name: "db", namespace: "shop" }, [], [], workloads).map((e) => [e.kind, e.name, e.via])).toEqual([
        ["CronJob", "nightly", ["volume"]],
        ["Deployment", "web", ["envFrom"]],
      ]);
    });

    it("find the claims a StatefulSet's claim templates make, and only those", () => {
      expect(usedBy({ kind: "PersistentVolumeClaim", name: "data-db-0", namespace: "shop" }, [], [], workloads)[0]).toMatchObject({ kind: "StatefulSet", name: "db", via: ["volumeClaimTemplate"] });
      expect(usedBy({ kind: "PersistentVolumeClaim", name: "data-db-x", namespace: "shop" }, [], [], workloads)).toEqual([]);
      expect(usedBy({ kind: "PersistentVolumeClaim", name: "data-dbz-0", namespace: "shop" }, [], [], workloads)).toEqual([]);
    });

    it("match a Service's selector against the templates' labels", () => {
      expect(usedBy({ kind: "Service", name: "worker", namespace: "shop", selector: { app: "worker" } }, pods, [], workloads)).toEqual([
        { kind: "Deployment", name: "worker", namespace: "shop", via: ["selector"], pods: 0, template: true, idle: true },
      ]);
    });
  });
});
