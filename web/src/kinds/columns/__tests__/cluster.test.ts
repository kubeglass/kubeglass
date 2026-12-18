// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { sortRows } from "@/components/resource-list/listState";
import type { APIGroupInfo } from "@/types/kubernetes";

import { buildRegistry, currentRegistry, setCurrentRegistry } from "../../registry";
import type { KubeObject, Row } from "../../types";
import {
  CLUSTER_EXTRAS,
  crdListHref,
  eventCount,
  eventLastSeen,
  failurePolicies,
  formatSeconds,
  leaseExpired,
  namespaceLabels,
  NODE_ACTIONS,
  nodeRoles,
  nodeTaints,
  podSecurityText,
  servedVersions,
  webhookRules,
  webhookTarget,
} from "../cluster";

const obj = (fields: Record<string, unknown>, meta: Partial<KubeObject["metadata"]> = {}): KubeObject => ({ metadata: { name: "x", uid: meta.name ?? "x", ...meta }, ...fields });

describe("nodes", () => {
  it("reads roles from node-role labels", () => {
    const n = obj({}, { labels: { "node-role.kubernetes.io/control-plane": "true", "node-role.kubernetes.io/etcd": "", "node-role.kubernetes.io/master": "true", "kubernetes.io/os": "linux" } });
    expect(nodeRoles(n)).toEqual(["control-plane", "etcd", "master"]);
    expect(nodeRoles(obj({}, { labels: { "kubernetes.io/role": "worker" } }))).toEqual(["worker"]);
    expect(nodeRoles(obj({}))).toEqual([]);
  });

  it("lists taints without the one cordoning adds", () => {
    const n = obj({ spec: { taints: [{ key: "node.kubernetes.io/unschedulable", effect: "NoSchedule" }, { key: "gpu", value: "true", effect: "NoExecute" }, { key: "node-role.kubernetes.io/control-plane", effect: "NoSchedule" }] } });
    expect(nodeTaints(n)).toEqual(["gpu=true:NoExecute", "node-role.kubernetes.io/control-plane:NoSchedule"]);
  });

  it("offers cordon or uncordon depending on the node", () => {
    const action = (id: string) => NODE_ACTIONS.find((a) => a.id === id)!;
    const schedulable: Row = { obj: obj({ spec: {} }) };
    const cordoned: Row = { obj: obj({ spec: { unschedulable: true } }) };
    expect(action("cordon").when!(schedulable)).toBe(true);
    expect(action("cordon").when!(cordoned)).toBe(false);
    expect(action("uncordon").when!(schedulable)).toBe(false);
    expect(action("uncordon").when!(cordoned)).toBe(true);
    // Drain is there for both, and changes the cluster, so read-only mode hides all three.
    expect(action("drain").when).toBeUndefined();
    expect(action("drain").danger).toBe(true);
    expect(NODE_ACTIONS.every((a) => a.mutates)).toBe(true);
  });
});

describe("namespaces", () => {
  it("shows the enforced Pod Security level first", () => {
    expect(podSecurityText({ "pod-security.kubernetes.io/warn": "restricted", "pod-security.kubernetes.io/enforce": "baseline", "pod-security.kubernetes.io/enforce-version": "latest" })).toBe("baseline · warn: restricted");
    expect(podSecurityText({ "pod-security.kubernetes.io/audit": "restricted" })).toBe("audit: restricted");
    // Modes at the enforced level add nothing; modes at the same other level share a label.
    expect(podSecurityText({ "pod-security.kubernetes.io/enforce": "restricted", "pod-security.kubernetes.io/warn": "restricted" })).toBe("restricted");
    expect(podSecurityText({ "pod-security.kubernetes.io/enforce": "privileged", "pod-security.kubernetes.io/warn": "baseline", "pod-security.kubernetes.io/audit": "baseline" })).toBe("privileged · warn, audit: baseline");
    expect(podSecurityText(undefined)).toBe("");
  });

  it("leaves the name label and Pod Security labels out of the label list", () => {
    expect(namespaceLabels({ "kubernetes.io/metadata.name": "shop", team: "payments", "pod-security.kubernetes.io/enforce": "baseline", istio: "" })).toEqual(["team=payments", "istio"]);
  });
});

describe("events", () => {
  it("finds when an event was last seen", () => {
    expect(eventLastSeen(obj({ lastTimestamp: "2026-10-04T07:16:25Z", eventTime: null }))).toBe("2026-10-04T07:16:25Z");
    // events.k8s.io-style events keep repeats in a series.
    expect(eventLastSeen(obj({ eventTime: "2026-10-04T01:21:10.270154Z", series: { count: 75, lastObservedTime: "2026-10-04T07:20:39.824837Z" } }))).toBe("2026-10-04T07:20:39.824837Z");
    expect(eventLastSeen(obj({}, { creationTimestamp: "2026-10-01T00:00:00Z" }))).toBe("2026-10-01T00:00:00Z");
  });

  it("counts repeats from count or the series", () => {
    expect(eventCount(obj({ count: 74 }))).toBe(74);
    expect(eventCount(obj({ series: { count: 75 } }))).toBe(75);
    expect(eventCount(obj({}))).toBe(1);
  });

  it("lists the newest first by default", () => {
    const ev = (name: string, lastTimestamp: string): Row => ({ obj: obj({ lastTimestamp }, { name, namespace: "ns" }) });
    const rows = [ev("old", "2026-10-04T06:00:00Z"), ev("new", "2026-10-04T07:30:00Z"), ev("mid", "2026-10-04T07:00:00Z")];
    const extras = CLUSTER_EXTRAS.events!;
    expect(sortRows(rows, extras.defaultSort!, extras.columns!, {}, extras.primary).map((r) => r.obj.metadata.name)).toEqual(["new", "mid", "old"]);
  });

  it("names the object the event is about", () => {
    const row: Row = { obj: obj({ involvedObject: { kind: "Pod", name: "crashy-7b4cb99bd-zvcc5", namespace: "shop", apiVersion: "v1" } }, { name: "crashy.18db2eed", namespace: "shop" }) };
    expect(CLUSTER_EXTRAS.events!.primary!.text(row)).toBe("Pod/crashy-7b4cb99bd-zvcc5");
    expect(CLUSTER_EXTRAS.events!.primary!.link!(row)).toBe("/resources/pods/shop/crashy-7b4cb99bd-zvcc5");
  });

  // As the Events tab reads it: Kubernetes writes an event in its object's namespace.
  it("links a namespaced object that names no namespace in the event's namespace, and a node without one", () => {
    const pod: Row = { obj: obj({ involvedObject: { kind: "Pod", apiVersion: "v1", name: "web-1" } }, { name: "web-1.17f3", namespace: "shop" }) };
    expect(CLUSTER_EXTRAS.events!.primary!.link!(pod)).toBe("/resources/pods/shop/web-1");
    const node: Row = { obj: obj({ involvedObject: { kind: "Node", name: "node-1" } }, { name: "node-1.17f3", namespace: "default" }) };
    expect(CLUSTER_EXTRAS.events!.primary!.link!(node)).toBe("/resources/nodes/node-1");
  });

  it("links an Endpoints object's event to its Endpoints page", () => {
    // The endpoint controller's event, as a cluster sends it: the kind is Endpoints, a kind discovery names.
    const core: APIGroupInfo = { name: "", preferredVersion: "v1", versions: ["v1"], resources: [
      { group: "", version: "v1", name: "pods", kind: "Pod", namespaced: true, verbs: ["get", "list", "watch"] },
      { group: "", version: "v1", name: "endpoints", kind: "Endpoints", namespaced: true, verbs: ["get", "list", "watch"] },
    ] };
    const before = currentRegistry();
    setCurrentRegistry(buildRegistry([core]));
    try {
      const row: Row = { obj: obj({ involvedObject: { kind: "Endpoints", apiVersion: "v1", name: "notification-svc", namespace: "production" }, reason: "NoPods" }, { name: "notification-svc.18db2f01", namespace: "production" }) };
      expect(CLUSTER_EXTRAS.events!.primary!.text(row)).toBe("Endpoints/notification-svc");
      expect(CLUSTER_EXTRAS.events!.primary!.link!(row)).toBe("/resources/endpoints/production/notification-svc");
    } finally {
      setCurrentRegistry(before);
    }
  });
});

describe("leases", () => {
  const now = Date.parse("2026-10-04T08:00:00Z");
  it("is expired when not renewed within its duration", () => {
    expect(leaseExpired(obj({ spec: { renewTime: "2026-10-04T07:59:30.000000Z", leaseDurationSeconds: 40 } }), now)).toBe(false);
    expect(leaseExpired(obj({ spec: { renewTime: "2026-10-04T07:59:00.000000Z", leaseDurationSeconds: 40 } }), now)).toBe(true);
    expect(leaseExpired(obj({ spec: { leaseDurationSeconds: 40 } }), now)).toBe(false);
  });

  it("shows durations in the largest whole unit", () => {
    expect(formatSeconds(15)).toBe("15s");
    expect(formatSeconds(90)).toBe("90s");
    expect(formatSeconds(120)).toBe("2m");
    expect(formatSeconds(3600)).toBe("1h");
    expect(formatSeconds(5400)).toBe("90m");
  });
});

describe("webhooks", () => {
  const config = obj({
    webhooks: [
      { name: "a", clientConfig: { service: { namespace: "gk", name: "svc", path: "/v1/admit", port: 443 } }, failurePolicy: "Ignore", rules: [{ operations: ["CREATE", "UPDATE"], resources: ["*"] }] },
      { name: "b", clientConfig: { service: { namespace: "gk", name: "svc", port: 8443 } }, rules: [{ operations: ["CREATE"], resources: ["namespaces"] }] },
      { name: "c", clientConfig: { url: "https://policy.example.com/validate" }, failurePolicy: "Fail", rules: [{ operations: ["CREATE", "UPDATE"], resources: ["*"] }] },
    ],
  });

  it("writes where requests go", () => {
    const hooks = config.webhooks as Parameters<typeof webhookTarget>[0][];
    expect(hooks.map(webhookTarget)).toEqual(["gk/svc/v1/admit", "gk/svc:8443", "https://policy.example.com/validate"]);
  });

  it("sums up failure policies and rules", () => {
    // Fail is the default when a webhook doesn't say.
    expect(failurePolicies(config)).toBe("Ignore, Fail");
    expect(webhookRules(config)).toBe("CREATE,UPDATE *; CREATE namespaces");
  });
});

describe("custom resource definitions", () => {
  const crd = obj({
    spec: {
      group: "cert-manager.io",
      names: { plural: "certificates", kind: "Certificate" },
      versions: [{ name: "v1", served: true, storage: true }, { name: "v1beta1", served: true, deprecated: true }, { name: "v1alpha2", served: false }],
    },
  });

  it("lists the served versions", () => {
    expect(servedVersions(crd)).toEqual(["v1", "v1beta1"]);
  });

  it("links to the list of its objects", () => {
    expect(crdListHref(crd)).toBe("/resources/certificates.cert-manager.io");
    expect(crdListHref(obj({ spec: {} }))).toBeUndefined();
  });
});
