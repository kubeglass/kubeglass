// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

import { detailQueryKey } from "@/lib/detail-key";

import { applyEventsToList, applySnapshot, patchRelatedCaches } from "../useResourceWatch";

const pod = (phase: string) => ({ metadata: { name: "web-1", namespace: "shop" }, status: { phase } });

// The cluster-wide pod watch only updated ["pods", ""], while namespace
// views and detail pages slowed their polling to 5 minutes because a watch
// was connected. They now get the same events.
describe("patchRelatedCaches", () => {
  it("updates the namespace's list and the detail page", () => {
    const qc = new QueryClient();
    qc.setQueryData(["pods", "shop"], [pod("Pending")]);
    qc.setQueryData(["pods", "blog"], []);
    qc.setQueryData(detailQueryKey("", "pods", "shop", "web-1"), { apiVersion: "v1", kind: "Pod", ...pod("Pending") });

    patchRelatedCaches(qc, "pods", [{
      eventType: "MODIFIED", resource: "pods", group: "", version: "v1",
      namespace: "shop", name: "web-1", resourceVersion: "2", object: pod("Running"),
    }]);

    expect(qc.getQueryData<ReturnType<typeof pod>[]>(["pods", "shop"])?.[0]?.status.phase).toBe("Running");
    expect(qc.getQueryData(["pods", "blog"])).toEqual([]);
    expect(qc.getQueryData(detailQueryKey("", "pods", "shop", "web-1"))).toMatchObject({ kind: "Pod", status: { phase: "Running" } });
  });

  // The YAML tab lost kubectl's last-applied copy whenever the app-wide
  // watch updated the page, and said the object changed on the cluster.
  it("keeps the whole object on the page, without managedFields only", () => {
    const qc = new QueryClient();
    const key = detailQueryKey("apps", "deployments", "shop", "web");
    qc.setQueryData(key, { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web", annotations: { "kubectl.kubernetes.io/last-applied-configuration": "{}" } } });
    patchRelatedCaches(qc, "deployments", [{
      eventType: "MODIFIED", resource: "deployments", group: "apps", version: "v1", namespace: "shop", name: "web", resourceVersion: "9",
      object: { metadata: { name: "web", resourceVersion: "9", annotations: { "kubectl.kubernetes.io/last-applied-configuration": "{}" }, managedFields: [{ manager: "kubectl" }] } },
    }]);
    expect(qc.getQueryData(key)).toEqual({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web", resourceVersion: "9", annotations: { "kubectl.kubernetes.io/last-applied-configuration": "{}" } } });
  });

  // The header and the problem banner read the server's summary, which only
  // the page's own fetch stored: after a rollback the page said Degraded and
  // offered to roll back to the broken revision for up to 5 minutes.
  it("gives the page the summary the event carries", () => {
    const qc = new QueryClient();
    const key = detailQueryKey("apps", "deployments", "shop", "web");
    const summaryKey = ["object-summary", "apps", "deployments", "shop", "web"];
    qc.setQueryData(key, { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web", resourceVersion: "8" } });
    qc.setQueryData(summaryKey, { tone: "error", state: "Degraded", problem: "RolloutStuck" });
    const event = (summary?: { tone: "ok"; state: string }) => ({
      eventType: "MODIFIED" as const, resource: "deployments", group: "apps", version: "v1", namespace: "shop", name: "web", resourceVersion: "9",
      object: { metadata: { name: "web", resourceVersion: "9" } }, summary,
    });

    patchRelatedCaches(qc, "deployments", [event({ tone: "ok", state: "Available" })]);
    expect(qc.getQueryData(summaryKey)).toEqual({ tone: "ok", state: "Available" });
    // An event without one leaves the last.
    patchRelatedCaches(qc, "deployments", [event()]);
    expect(qc.getQueryData(summaryKey)).toEqual({ tone: "ok", state: "Available" });
  });

  // The detail cache was keyed by kind only, so every custom resource
  // shared "customresource": a GitRepository's page showed the
  // Kustomization of the same name.
  it("touches only the detail cache of the object's own group and resource", () => {
    const qc = new QueryClient();
    const kustomization = detailQueryKey("kustomize.toolkit.fluxcd.io", "kustomizations", "flux-system", "podinfo");
    const gitRepository = detailQueryKey("source.toolkit.fluxcd.io", "gitrepositories", "flux-system", "podinfo");
    qc.setQueryData(kustomization, { kind: "Kustomization", metadata: { name: "podinfo" } });
    qc.setQueryData(gitRepository, { kind: "GitRepository", metadata: { name: "podinfo" } });
    patchRelatedCaches(qc, "gitrepositories", [{
      eventType: "MODIFIED", resource: "gitrepositories", group: "source.toolkit.fluxcd.io", version: "v1",
      namespace: "flux-system", name: "podinfo", resourceVersion: "3", object: { metadata: { name: "podinfo", resourceVersion: "3" } },
    }]);
    expect(qc.getQueryData(kustomization)).toEqual({ kind: "Kustomization", metadata: { name: "podinfo" } });
    expect(qc.getQueryData(gitRepository)).toMatchObject({ kind: "GitRepository", metadata: { resourceVersion: "3" } });
  });
});

// A batch of a rollout's events copied the whole cluster's pod list and
// indexed it again for every event.
describe("applyEventsToList", () => {
  const p = (name: string, phase: string) => ({ metadata: { name, namespace: "shop" }, status: { phase } });
  const evt = (eventType: "ADDED" | "MODIFIED" | "DELETED", name: string, phase = "Running") => ({
    eventType, resource: "pods", group: "", version: "v1", namespace: "shop", name, resourceVersion: "1", object: p(name, phase),
  });

  it("applies a batch in order with one copy of the list", () => {
    const items = [p("a", "Pending"), p("b", "Pending"), p("c", "Running")];
    const slice = vi.spyOn(Array.prototype, "slice");
    const next = applyEventsToList(items, [evt("MODIFIED", "a"), evt("DELETED", "b"), evt("ADDED", "d"), evt("MODIFIED", "d", "Failed"), evt("DELETED", "zz")]);
    const copies = slice.mock.calls.length;
    slice.mockRestore();
    expect(copies).toBe(1);
    expect(next.map((i) => `${i.metadata?.name}:${(i.status as { phase: string }).phase}`)).toEqual(["a:Running", "c:Running", "d:Failed"]);
    expect(items[0]!.status.phase).toBe("Pending");
  });

  it("returns the same list when nothing changed", () => {
    const items = [p("a", "Running")];
    expect(applyEventsToList(items, [evt("DELETED", "gone")])).toBe(items);
    expect(applyEventsToList(items, [])).toBe(items);
  });
});

describe("applySnapshot", () => {
  // With allowed namespaces set, every namespace is ["pods", "", "blog,shop"], which the
  // cluster-wide watch didn't reach while it slowed its polling to 5 minutes.
  it("keeps the allowed namespaces' list as current as the namespaces' own", () => {
    const qc = new QueryClient();
    const allowed = ["pods", "", "blog,shop"];
    qc.setQueryData(allowed, [pod("Stale")]);
    const items = [
      { metadata: { name: "web-1", namespace: "shop" }, status: { phase: "Running" } },
      { metadata: { name: "db", namespace: "blog" }, status: { phase: "Running" } },
      { metadata: { name: "coredns", namespace: "kube-system" }, status: { phase: "Running" } },
    ];
    applySnapshot(qc, ["pods", ""], items);
    expect(qc.getQueryData(allowed)).toEqual([items[0], items[1]]);

    patchRelatedCaches(qc, "pods", [
      { eventType: "MODIFIED", resource: "pods", group: "", version: "v1", namespace: "shop", name: "web-1", resourceVersion: "2", object: pod("Failed") },
      { eventType: "ADDED", resource: "pods", group: "", version: "v1", namespace: "kube-system", name: "metrics", resourceVersion: "3", object: { metadata: { name: "metrics", namespace: "kube-system" } } },
    ]);
    const list = qc.getQueryData<{ metadata: { name: string }; status?: { phase: string } }[]>(allowed);
    expect(list?.map((p) => `${p.metadata.name}:${p.status?.phase}`)).toEqual(["web-1:Failed", "db:Running"]);
  });

  it("replaces the list and the namespaces' lists", () => {
    const qc = new QueryClient();
    qc.setQueryData(["pods", "shop"], [pod("Stale")]);
    const items = [
      { metadata: { name: "web-1", namespace: "shop" }, status: { phase: "Running" } },
      { metadata: { name: "db", namespace: "blog" }, status: { phase: "Running" } },
    ];
    applySnapshot(qc, ["pods", ""], items);
    expect(qc.getQueryData(["pods", ""])).toHaveLength(2);
    expect(qc.getQueryData(["pods", "shop"])).toEqual([items[0]]);
  });
});
