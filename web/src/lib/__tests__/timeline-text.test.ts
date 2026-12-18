// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { TimelineEntry, TimelineSource } from "@/hooks/observability/useTimeline";

import { entryDetail, entryLogsHref, entryText, entryTitle, groupText, kindPlural, reasonParts, sourcesMissing, sourcesText } from "../timeline-text";

const AT = "2026-10-06T10:00:41.000Z";

const deletedRun = (names: string[], namespace = "kg-cache"): TimelineEntry => ({
  timestamp: AT, source: "change", severity: "warning", category: "change", title: "deleted", detail: "", count: 1,
  resource: { kind: "ConfigMap", name: names[0]!, namespace },
  change: { id: 7, time: AT, action: "deleted", resource: "configmaps", kind: "ConfigMap", namespace, name: names[0]! },
  group: { count: names.length, since: "2026-10-06T10:00:01.000Z", names },
});

const event = (extra: Partial<TimelineEntry> = {}): TimelineEntry => ({
  timestamp: AT, source: "event", severity: "warning", category: "crash", title: "BackOff", detail: "Back-off restarting failed container", count: 235,
  resource: { kind: "Pod", name: "web-1", namespace: "shop" }, actor: "kubelet", container: "web", ...extra,
});

describe("a container that stopped", () => {
  const stop = (extra: Partial<TimelineEntry>): TimelineEntry => ({
    timestamp: AT, source: "pod-transition", severity: "warning", category: "crash", title: "Container restarted",
    detail: "Container web exited with code 2", count: 1, container: "web", resource: { kind: "Pod", name: "web-1", namespace: "shop" }, ...extra,
  });

  it("is worded by its code, in the UI language", () => {
    const exited = stop({ code: "container-exited", params: { container: "web", exitCode: "2" } });
    expect(entryTitle(exited)).toBe("Container restarted");
    expect(entryDetail(exited)).toBe("Container web exited with code 2");
    expect(entryText(exited)).toBe("Container web exited with code 2");
    const oom = stop({ title: "OOMKilled", code: "container-oom-killed", params: { container: "app", exitCode: "137" } });
    expect(entryTitle(oom)).toBe("OOMKilled");
    expect(entryDetail(oom)).toBe("Container app went over its memory limit and was killed (exit code 137)");
    expect(entryDetail(stop({ code: "container-restarted", params: { container: "web", exitCode: "0", restarts: "1234" } }))).toBe("Container web restarted (restart count: 1234)");
    // A container that stopped with an error and hasn't run again, as a Job's.
    const failed = stop({ title: "Container failed", code: "container-failed", params: { container: "run", exitCode: "1" } });
    expect(entryTitle(failed)).toBe("Container failed");
    expect(entryDetail(failed)).toBe("Container run exited with code 1");
  });

  it("keeps the server's English without a code, as an event's reason and message stay", () => {
    expect(entryDetail(stop({ detail: "Container web exited with code 2" }))).toBe("Container web exited with code 2");
    expect(entryTitle(event())).toBe("BackOff");
    expect(entryDetail(event())).toBe("Back-off restarting failed container");
  });
});

describe("groupText", () => {
  it("says how many objects of a kind a bulk change touched, and where", () => {
    const names = Array.from({ length: 2999 }, (_, i) => `cm-${i}`);
    expect(groupText(deletedRun(names))).toBe("2,999 ConfigMaps deleted in kg-cache");
    expect(entryText(deletedRun(names))).toBe("2,999 ConfigMaps deleted in kg-cache");
    expect(groupText(deletedRun(["a", "b"], ""))).toBe("2 ConfigMaps deleted");
  });

  it("counts a run of events by its objects, with the newest's message", () => {
    const run = event({ title: "Killing", detail: "Stopping container web", count: 1, group: { count: 6, since: AT, names: ["a", "b", "c", "d", "e", "f"] } });
    expect(entryText(run)).toBe("6 Pods in shop · Stopping container web");
  });

  it("says how many times one object changed, then what changed last", () => {
    const run: TimelineEntry = {
      ...deletedRun(["api"]), title: "updated",
      change: { id: 9, time: AT, action: "updated", resource: "deployments", kind: "Deployment", namespace: "shop", name: "api", fields: [{ path: "spec.replicas", old: "2", new: "3" }] },
      resource: { kind: "Deployment", name: "api", namespace: "shop" },
      group: { count: 8, since: AT, names: ["api"] },
    };
    expect(entryText(run)).toBe("8 times · Replicas: 2 → 3");
  });

  it("is empty for an entry that stands for itself", () => {
    expect(groupText(event())).toBe("");
    expect(entryText(event())).toBe("Back-off restarting failed container");
  });
});

describe("kindPlural", () => {
  it("names built-in kinds as the sidebar does, and others by their kind", () => {
    expect(kindPlural("ConfigMap")).toBe("ConfigMaps");
    expect(kindPlural("Pod")).toBe("Pods");
    expect(kindPlural("Widget")).toBe("Widget");
  });
});

describe("entryLogsHref", () => {
  it("opens a pod's logs at the time of its event, on the container it names", () => {
    expect(entryLogsHref(event())).toBe(`/resources/pods/shop/web-1?tab=logs&container=web&at=${encodeURIComponent(AT)}`);
  });

  it("has nothing for a pod that is gone, once the pods are known", () => {
    expect(entryLogsHref(event(), () => true)).toBeUndefined();
    expect(entryLogsHref(event(), () => false)).toBeDefined();
  });

  it("opens the run that stopped for a container that stopped", () => {
    const stopped = event({ source: "pod-transition", title: "OOMKilled", container: "app" });
    expect(entryLogsHref(stopped)).toBe(`/resources/pods/shop/web-1?tab=logs&container=app&previous=1&at=${encodeURIComponent(AT)}`);
  });

  it("opens a workload's logs at the time it changed", () => {
    const change: TimelineEntry = {
      timestamp: AT, source: "change", severity: "info", category: "change", title: "updated", detail: "", count: 1,
      resource: { kind: "Deployment", name: "api", namespace: "shop" },
      change: { id: 3, time: AT, action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "shop", name: "api" },
    };
    expect(entryLogsHref(change)).toBe(`/resources/deployments/shop/api?tab=logs&at=${encodeURIComponent(AT)}`);
  });

  it("has nothing for a deleted object, a run, or a kind without logs", () => {
    expect(entryLogsHref(deletedRun(["a"]))).toBeUndefined();
    expect(entryLogsHref(event({ group: { count: 6, since: AT, names: ["web-1"] } }))).toBeUndefined();
    expect(entryLogsHref(event({ resource: { kind: "HorizontalPodAutoscaler", name: "web", namespace: "shop" } }))).toBeUndefined();
    expect(entryLogsHref(event({ resource: undefined }))).toBeUndefined();
  });
});

describe("reasonParts", () => {
  it("splits a reason between its words", () => {
    expect(reasonParts("FailedGetResourceMetric")).toEqual(["Failed", "Get", "Resource", "Metric"]);
    expect(reasonParts("OOMKilled")).toEqual(["OOMKilled"]);
    expect(reasonParts("Container restarted")).toEqual(["Container restarted"]);
  });
});

describe("what the timeline couldn't read", () => {
  const both = (s: Omit<TimelineSource, "resource">): TimelineSource[] => [{ resource: "events", ...s }, { resource: "pods", ...s }];

  it("says nothing when it read everything asked for", () => {
    expect(sourcesText(undefined)).toBe("");
    expect(sourcesText([])).toBe("");
    expect(sourcesMissing([])).toBe(false);
    // The allowed namespaces, each read.
    const asked = both({ namespaces: ["shop", "pay"] });
    expect(sourcesText(asked)).toBe("");
    expect(sourcesMissing(asked)).toBe(false);
  });

  it("names the namespaces it read when the user may not list across the cluster", () => {
    const found = both({ namespaces: ["kg-edge"], clusterDenied: true });
    expect(sourcesText(found)).toBe("The Timeline has events and containers that stopped from kg-edge only: you can't list events or pods across the cluster.");
    expect(sourcesMissing(found)).toBe(true);
  });

  it("says when it found no namespace to read", () => {
    expect(sourcesText(both({ clusterDenied: true }))).toBe(
      "You can't list events or pods across the cluster or in any namespace KubeGlass knows of, so events and containers that stopped aren't included. Pick a namespace you can read, or add the ones you use under Settings › Clusters › Allowed namespaces.",
    );
    expect(sourcesText(both({ clusterDenied: true, denied: ["default"] }))).toMatch(/^You can't list events or pods across the cluster or in any namespace/);
  });

  it("names the namespaces the user may not list a source in", () => {
    expect(sourcesText([{ resource: "events", denied: ["shop"] }])).toBe("You can't list events in shop, so its events aren't included.");
    expect(sourcesText(both({ namespaces: ["a"], denied: ["b", "c", "d", "e", "f"] }))).toBe(
      "You can't list events or pods in 5 namespaces, so their events and containers that stopped aren't included: b, c, d and 2 more.",
    );
  });

  it("says each source apart when they were read differently", () => {
    const text = sourcesText([{ resource: "events", denied: ["shop"] }, { resource: "pods", error: "etcdserver: request timed out" }]);
    expect(text).toBe("You can't list events in shop, so its events aren't included. KubeGlass couldn't read containers that stopped (etcdserver: request timed out).");
    expect(sourcesText([{ resource: "pods", namespaces: ["a"], error: "the server is currently unable to handle the request" }])).toBe(
      "KubeGlass couldn't read containers that stopped in every namespace (the server is currently unable to handle the request).",
    );
    // Refused across the cluster, and the namespace found failed.
    expect(sourcesText([{ resource: "events", clusterDenied: true, error: "etcdserver: request timed out" }])).toBe("KubeGlass couldn't read events (etcdserver: request timed out).");
  });

  it("counts the namespaces it left out", () => {
    const many = both({ namespaces: Array.from({ length: 25 }, (_, i) => `ns-${i}`), clusterDenied: true, leftOut: 15 });
    expect(sourcesText(many)).toMatch(/from ns-0, ns-1, ns-2 and 22 more only: .* KubeGlass reads events and containers that stopped in at most 25 namespaces at a time, so it leaves out 15 more\.$/);
    expect(sourcesMissing(many)).toBe(true);
  });
});
