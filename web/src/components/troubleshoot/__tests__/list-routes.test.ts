// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it, vi } from "vitest";

const asked = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("@/lib/api", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  apiClient: {
    get: vi.fn(async (path: string) => {
      asked.paths.push(path);
      return { data: [] };
    }),
    getText: vi.fn(async () => ""),
  },
}));
vi.mock("../types", async (orig) => ({ ...(await orig<Record<string, unknown>>()), delay: async () => {}, fetchResourceEvents: async () => [] }));

import { runDeploymentSteps } from "../deployment-steps";
import { runPodSteps } from "../pod-steps";
import { runServiceSteps } from "../service-steps";

const steps = () => {
  const out = new Map<string, { status?: string; detail?: string }>();
  return { out, update: (id: string, patch: { status?: string; detail?: string }) => out.set(id, { ...out.get(id), ...patch }) };
};

// The server has no typed list of ResourceQuotas, PVCs or NetworkPolicies, so these checks failed with a 404 on every visit.
describe("the checks that list a kind in the namespace", () => {
  it("read ResourceQuotas from the list every kind's page reads", async () => {
    const { out, update } = steps();
    await runDeploymentSteps({ spec: { replicas: 1, selector: { matchLabels: { app: "web" } } }, status: {} }, "shop", "web", update, new AbortController().signal);
    expect(asked.paths).toContain("/api/v1/objects/_core/v1/resourcequotas?namespace=shop");
    expect(out.get("deploy-quotas")?.status).toBe("pass");
  });

  it("read a pod's PersistentVolumeClaims and a Service's NetworkPolicies the same way", async () => {
    const pod = { metadata: { name: "web-1" }, spec: { containers: [{ name: "main" }], volumes: [{ name: "data", persistentVolumeClaim: { claimName: "data" } }] }, status: { phase: "Running", containerStatuses: [] } };
    await runPodSteps(pod, "shop", "web-1", steps().update, new AbortController().signal);
    expect(asked.paths).toContain("/api/v1/objects/_core/v1/persistentvolumeclaims?namespace=shop");
    await runServiceSteps({ spec: { selector: { app: "web" }, ports: [] } }, "shop", "web", steps().update, new AbortController().signal);
    expect(asked.paths).toContain("/api/v1/objects/networking.k8s.io/v1/networkpolicies?namespace=shop");
    expect(asked.paths.some((p) => /\/namespaces\/shop\/(resourcequotas|persistentvolumeclaims|networkpolicies)/.test(p))).toBe(false);
  });
});
