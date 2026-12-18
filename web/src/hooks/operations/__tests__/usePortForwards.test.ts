// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { buildRegistry } from "@/kinds/registry";
import type { KubeObject } from "@/kinds/types";
import type * as ApiModule from "@/lib/api";
import { useAppStore } from "@/stores/appStore";

import {
  canPortForwardKind,
  dismissEndedForward,
  type EndedForward,
  forwardsToWorkload,
  mergeEndedForwards,
  NoReadyPodError,
  noteForwards,
  type PortForward,
  portForwardTarget,
  readyPodFor,
  restartPortForward,
  startPortForward,
  stopPortForward,
  suggestLocalPort,
} from "../usePortForwards";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof ApiModule>()), apiClient: api }));

const registry = buildRegistry(undefined);
const kind = (name: string) => registry.resolve(name)!;

function forward(id: string, localPort: number, extra: Partial<PortForward> = {}): PortForward {
  return { id, namespace: "shop", pod: "web-1", localPort, remotePort: 80, createdAt: "2026-10-05T10:00:00Z", expiresAt: "2026-10-05T22:00:00Z", ...extra };
}

function pod(name: string, created: string, ready: boolean, extra: Partial<KubeObject> = {}): KubeObject {
  return {
    metadata: { name, namespace: "shop", creationTimestamp: created },
    status: { phase: "Running", conditions: [{ type: "Ready", status: ready ? "True" : "False" }] },
    ...extra,
  };
}

/** What useEndedForwards returns, read from the saved store without rendering. */
function ended(): { id: string }[] {
  const saved = JSON.parse(localStorage.getItem("kubeglass-port-forwards") ?? "{}") as { state?: { ended?: { id: string }[] } };
  return saved.state?.ended ?? [];
}

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  api.delete.mockReset();
  noteForwards([]);
});

describe("suggestLocalPort", () => {
  it("keeps ports from 1024 and moves lower ones above 8000", () => {
    expect(suggestLocalPort(8080)).toBe(8080);
    expect(suggestLocalPort(5432)).toBe(5432);
    expect(suggestLocalPort(80)).toBe(8080);
    expect(suggestLocalPort(443)).toBe(8443);
    expect(suggestLocalPort(1023)).toBe(9023);
  });

  it("skips ports other forwards use", () => {
    expect(suggestLocalPort(80, [8080, 8081])).toBe(8082);
    expect(suggestLocalPort(3000, [3000])).toBe(3001);
  });
});

describe("portForwardTarget", () => {
  it("forwards pods, Services and the workloads that run pods", () => {
    expect(canPortForwardKind(kind("pods"))).toBe(true);
    expect(canPortForwardKind(kind("services"))).toBe(true);
    expect(canPortForwardKind(kind("deployments"))).toBe(true);
    expect(canPortForwardKind(kind("statefulsets"))).toBe(true);
    expect(canPortForwardKind(kind("configmaps"))).toBe(false);
  });

  it("reads each kind's ports", () => {
    const meta = { name: "web", namespace: "shop" };
    expect(portForwardTarget(kind("services"), { metadata: meta, spec: { ports: [{ port: 80, name: "http" }] } }))
      .toEqual({ kind: "service", namespace: "shop", name: "web", ports: [{ port: 80, name: "http", protocol: undefined }] });
    expect(portForwardTarget(kind("pods"), { metadata: meta, spec: { containers: [{ ports: [{ containerPort: 8080 }] }] } }))
      .toEqual({ kind: "pod", namespace: "shop", name: "web", ports: [{ port: 8080, name: undefined, protocol: undefined }] });
    const selector = { matchLabels: { app: "web" } };
    expect(portForwardTarget(kind("deployments"), { metadata: meta, spec: { selector, template: { spec: { containers: [{ ports: [{ containerPort: 3000, name: "web" }] }] } } } }))
      .toEqual({ kind: "workload", kindName: "Deployment", namespace: "shop", name: "web", selector, ports: [{ port: 3000, name: "web", protocol: undefined }] });
    expect(portForwardTarget(kind("configmaps"), { metadata: meta })).toBeUndefined();
  });
});

describe("readyPodFor", () => {
  it("asks for the workload's pods and picks the oldest ready one", async () => {
    api.get.mockResolvedValue({ data: [
      pod("web-new", "2026-10-05T10:00:00Z", true),
      pod("web-starting", "2026-10-01T10:00:00Z", false),
      pod("web-old", "2026-10-02T10:00:00Z", true),
      pod("web-going", "2026-09-01T10:00:00Z", true, { metadata: { name: "web-going", deletionTimestamp: "2026-10-05T10:00:00Z" } }),
    ] });
    expect(await readyPodFor("shop", { matchLabels: { app: "web" } })).toBe("web-old");
    expect(api.get.mock.calls[0]![0]).toBe("/api/v1/objects/_core/v1/pods?namespace=shop&labelSelector=app%3Dweb");
  });

  it("finds nothing without a selector or a ready pod", async () => {
    expect(await readyPodFor("shop", undefined)).toBeUndefined();
    api.get.mockResolvedValue({ data: [pod("web-starting", "2026-10-01T10:00:00Z", false)] });
    expect(await readyPodFor("shop", { matchLabels: { app: "web" } })).toBeUndefined();
  });
});

describe("startPortForward", () => {
  const qc = () => new QueryClient();

  it("forwards a workload to a ready pod", async () => {
    api.get.mockResolvedValue({ data: [pod("web-1", "2026-10-01T10:00:00Z", true)] });
    api.post.mockResolvedValue({ data: forward("f1", 8080) });
    await startPortForward(qc(), { kind: "workload", namespace: "shop", name: "web", remotePort: 80, localPort: 8080, selector: { matchLabels: { app: "web" } } });
    expect(api.post).toHaveBeenCalledWith("/api/v1/namespaces/shop/portforward", { podName: "web-1", remotePort: 80, localPort: 8080 }, { signal: undefined });
  });

  it("says when a workload has no ready pod", async () => {
    api.get.mockResolvedValue({ data: [] });
    await expect(startPortForward(qc(), { kind: "workload", namespace: "shop", name: "web", remotePort: 80, localPort: 8080, selector: { matchLabels: { app: "web" } } }))
      .rejects.toBeInstanceOf(NoReadyPodError);
    expect(api.post).not.toHaveBeenCalled();
  });

  it("sends a Service's name for the server to pick a pod", async () => {
    api.post.mockResolvedValue({ data: forward("f1", 8080, { service: "web", servicePort: 80 }) });
    await startPortForward(qc(), { kind: "service", namespace: "shop", name: "web", remotePort: 80, localPort: 8080 });
    expect(api.post).toHaveBeenCalledWith("/api/v1/namespaces/shop/portforward", { serviceName: "web", remotePort: 80, localPort: 8080 }, { signal: undefined });
  });

  it("restarts a forward on the same local port", async () => {
    api.delete.mockResolvedValue({});
    api.post.mockResolvedValue({ data: forward("f2", 8080, { service: "web", servicePort: 80 }) });
    await restartPortForward(qc(), forward("f1", 8080, { service: "web", servicePort: 80, remotePort: 8081 }), true);
    expect(api.delete).toHaveBeenCalledWith("/api/v1/portforward/f1");
    expect(api.post).toHaveBeenCalledWith("/api/v1/namespaces/shop/portforward", { serviceName: "web", remotePort: 80, localPort: 8080 }, { signal: undefined });
  });
});

describe("a forward opened on a workload", () => {
  const selector = { matchLabels: { app: "web" } };

  it("starts again on a ready pod of the workload, not the pod a rollout replaced", async () => {
    api.get.mockResolvedValue({ data: [pod("web-7d9f8-aaaaa", "2026-10-01T10:00:00Z", true)] });
    api.post.mockResolvedValue({ data: forward("w1", 8080, { pod: "web-7d9f8-aaaaa" }) });
    const first = await startPortForward(new QueryClient(), { kind: "workload", namespace: "shop", name: "web", remotePort: 80, localPort: 8080, selector });
    // The rollout replaced the pod; the forward ended.
    api.get.mockResolvedValue({ data: [pod("web-5c6b7-bbbbb", "2026-10-06T10:00:00Z", true)] });
    api.post.mockResolvedValue({ data: forward("w2", 8080, { pod: "web-5c6b7-bbbbb" }) });
    await restartPortForward(new QueryClient(), first!, false);
    expect(api.post).toHaveBeenLastCalledWith("/api/v1/namespaces/shop/portforward", { podName: "web-5c6b7-bbbbb", remotePort: 80, localPort: 8080 }, { signal: undefined });
  });

  it("is told apart from another workload whose name starts the same", () => {
    const workloads = { w1: { name: "api-gateway" } };
    expect(forwardsToWorkload(forward("w1", 8080, { pod: "api-gateway-7d9f8-aaaaa" }), "api", workloads)).toBe(false);
    expect(forwardsToWorkload(forward("w1", 8080, { pod: "api-gateway-7d9f8-aaaaa" }), "api-gateway", workloads)).toBe(true);
    // Started elsewhere: by the names the workload's pods have.
    expect(forwardsToWorkload(forward("x", 8081, { pod: "api-gateway-7d9f8-aaaaa" }), "api", {})).toBe(false);
    expect(forwardsToWorkload(forward("x", 8081, { pod: "api-7d9f8-aaaaa" }), "api", {})).toBe(true);
    expect(forwardsToWorkload(forward("x", 8081, { pod: "db-0" }), "db", {})).toBe(true);
  });
});

describe("noteForwards", () => {
  it("keeps forwards that went away by themselves, not the ones stopped here", async () => {
    noteForwards([forward("a", 8080), forward("b", 8081)]);
    api.delete.mockResolvedValue({});
    await stopPortForward(new QueryClient(), "b");
    noteForwards([]);
    expect(ended().map((f) => f.id)).toEqual(["a"]);
    // The same list again changes nothing.
    noteForwards([]);
    expect(ended().map((f) => f.id)).toEqual(["a"]);
  });

  it("drops an ended forward once its port forwards again, and every one after a day", () => {
    noteForwards([forward("a", 8080), forward("c", 9000)]);
    noteForwards([forward("c", 9000)]);
    expect(ended().map((f) => f.id)).toEqual(["a"]);
    noteForwards([forward("c", 9000), forward("a2", 8080)]);
    expect(ended()).toEqual([]);

    noteForwards([forward("d", 7000)]);
    noteForwards([]);
    expect(ended().map((f) => f.id)).toEqual(["d", "c", "a2"]);
    noteForwards([forward("e", 7001)], Date.now() + 25 * 60 * 60 * 1000);
    expect(ended()).toEqual([]);
  });

  it("remembers the cluster of a forward started here", async () => {
    useAppStore.setState({ currentContext: "colima" });
    api.post.mockResolvedValue({ data: forward("f9", 8090) });
    await startPortForward(new QueryClient(), { kind: "pod", namespace: "shop", name: "web-1", remotePort: 80, localPort: 8090 });
    const state = JSON.parse(localStorage.getItem("kubeglass-port-forwards") ?? "{}").state;
    expect(state.contexts.f9).toBe("colima");
  });
});

describe("mergeEndedForwards", () => {
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const mine = (id: string, port: number, minutesAgo: number): EndedForward => ({ ...forward(id, port), endedAt: at(minutesAgo) });
  const server = (id: string, port: number, minutesAgo: number) => ({ ...forward(id, port), ended: { at: at(minutesAgo), reason: "pod_gone" } });

  it("adds the server's ended forwards this browser didn't see end, newest first", () => {
    const b = server("b", 9090, 1);
    const merged = mergeEndedForwards([mine("a", 8080, 5)], [server("a", 8080, 5), b, server("c", 7070, 10)], [], []);
    expect(merged.map((f) => f.id)).toEqual(["b", "a", "c"]);
    expect(merged[0]).toMatchObject({ id: "b", localPort: 9090, endedAt: b.ended.at });
    expect(merged[0]).not.toHaveProperty("ended");
  });

  it("leaves out the ones removed here and the ones started again on their port", () => {
    const merged = mergeEndedForwards([], [server("b", 9090, 1), server("c", 7070, 2)], [forward("new", 7070)], ["b"]);
    expect(merged).toEqual([]);
  });

  it("remembers a removed one so the server's list doesn't bring it back", () => {
    noteForwards([forward("gone", 8181)]);
    noteForwards([]);
    expect(ended().map((f) => f.id)).toContain("gone");
    dismissEndedForward("gone");
    const saved = JSON.parse(localStorage.getItem("kubeglass-port-forwards") ?? "{}") as { state?: { dismissed?: string[] } };
    expect(ended().map((f) => f.id)).not.toContain("gone");
    expect(saved.state?.dismissed).toContain("gone");
  });
});
