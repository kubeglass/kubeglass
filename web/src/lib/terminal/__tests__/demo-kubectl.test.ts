// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { getDemoResponse } from "@/lib/demo-data";

import { demoKubectl, humanDuration, table } from "../demo-kubectl";

const get = (path: string) => getDemoResponse(path);
const MIN = 60_000;

describe("humanDuration", () => {
  it("formats ages as kubectl does", () => {
    expect(humanDuration(45_000)).toBe("45s");
    expect(humanDuration(5 * MIN + 30_000)).toBe("5m30s");
    expect(humanDuration(50 * MIN)).toBe("50m");
    expect(humanDuration(6 * 60 * MIN + 15 * MIN)).toBe("6h15m");
    expect(humanDuration(30 * 60 * MIN)).toBe("30h");
    expect(humanDuration(3 * 24 * 60 * MIN)).toBe("3d");
    expect(humanDuration(30 * 24 * 60 * MIN)).toBe("30d");
  });
});

describe("table", () => {
  it("pads each column to its longest cell plus three, at least ten", () => {
    expect(table([["NAME", "AGE"], ["a-long-pod-name", "3d"]])).toEqual([
      "NAME              AGE",
      "a-long-pod-name   3d",
    ]);
  });
});

describe("demoKubectl", () => {
  it("lists the namespace's pods from the demo cluster", () => {
    const out = demoKubectl("kubectl get pods", "production", get)!;
    expect(out[0]).toMatch(/^NAME\s+READY\s+STATUS\s+RESTARTS\s+AGE$/);
    expect(out.some((l) => l.startsWith("postgres-primary-0 "))).toBe(true);
    expect(out.find((l) => l.startsWith("notification-svc-"))).toMatch(/0\/1\s+CrashLoopBackOff\s+14 \(\S+ ago\)/);
    // Its proxy is a native sidecar, which READY counts as kubectl 1.29 does.
    expect(out.find((l) => l.startsWith("payment-service-"))).toMatch(/\s2\/2\s+Running\s/);
    // Every row's STATUS starts where the header's does.
    const at = out[0]!.indexOf("STATUS");
    for (const line of out.slice(1)) expect(line[at - 1]).toBe(" ");
  });

  it("takes -n, -A, -l and -o wide", () => {
    expect(demoKubectl("kubectl get po -n staging", "production", get)!.some((l) => l.startsWith("ml-pipeline-runner-qr901"))).toBe(true);
    expect(demoKubectl("kubectl get pods -A", "production", get)![0]).toMatch(/^NAMESPACE\s+NAME/);
    expect(demoKubectl("kubectl get pods -l app=api-gateway", "production", get)!).toHaveLength(4);
    expect(demoKubectl("kubectl get pods -o wide", "production", get)![0]).toMatch(/IP\s+NODE\s+NOMINATED NODE\s+READINESS GATES$/);
    expect(demoKubectl("kubectl get pods -o name -n monitoring", "production", get)).toContain("pod/prometheus-server-0");
  });

  it("says when a namespace has none or a name isn't there", () => {
    expect(demoKubectl("kubectl get pods", "kube-public", get)).toEqual(["No resources found in kube-public namespace."]);
    expect(demoKubectl("kubectl get pods nope", "production", get)).toEqual(['Error from server (NotFound): pods "nope" not found']);
  });

  it("lists deployments and nodes", () => {
    expect(demoKubectl("kubectl get deploy", "production", get)!.find((l) => l.startsWith("notification-svc "))).toMatch(/0\/1/);
    const nodes = demoKubectl("kubectl get nodes", "production", get)!;
    expect(nodes[0]).toMatch(/^NAME\s+STATUS\s+ROLES\s+AGE\s+VERSION$/);
    expect(nodes.slice(1).every((l) => /\sReady\s/.test(l))).toBe(true);
  });

  it("leaves other commands to the canned answers", () => {
    expect(demoKubectl("kubectl get svc", "production", get)).toBeNull();
    expect(demoKubectl("ls -la", "production", get)).toBeNull();
  });
});

describe("demoKubectl version", () => {
  const get = (path: string) => getDemoResponse(path);
  const info = getDemoResponse<{ data: { kubernetesVersion: string; gitVersion: string } }>("/api/v1/cluster/info").data;

  it("prints the demo cluster's own version, as kubectl 1.36 does", () => {
    expect(demoKubectl("kubectl version", "default", get)).toEqual([
      `Client Version: ${info.kubernetesVersion}`,
      "Kustomize Version: v5.8.1",
      `Server Version: ${info.gitVersion}`,
    ]);
    expect(demoKubectl("kubectl version --client", "default", get)).toEqual([`Client Version: ${info.kubernetesVersion}`, "Kustomize Version: v5.8.1"]);
  });

  it("refuses --short, which kubectl 1.28 removed", () => {
    expect(demoKubectl("kubectl version --short", "default", get)).toEqual(["error: unknown flag: --short", "See 'kubectl version --help' for usage."]);
  });

  it("leaves other flags to the shell's canned answers", () => {
    expect(demoKubectl("kubectl version -o json", "default", get)).toBeNull();
  });
});
