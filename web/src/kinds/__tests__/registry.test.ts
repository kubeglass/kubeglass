// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { APIGroupInfo } from "@/types/kubernetes";

import { objectHref, parseResourcePath } from "../paths";
import { buildRegistry, pluralLabel } from "../registry";

const res = (group: string, version: string, name: string, kind: string, namespaced = true, shortNames: string[] = [], verbs = ["get", "list", "watch"]) =>
  ({ group, version, name, kind, namespaced, shortNames, verbs });

const groups: APIGroupInfo[] = [
  { name: "", preferredVersion: "v1", versions: ["v1"], resources: [res("", "v1", "pods", "Pod", true, ["po"]), res("", "v1", "nodes", "Node", false, ["no"]), res("", "v1", "endpoints", "Endpoints"), res("", "v1", "pods/log", "Pod")] },
  { name: "apps", preferredVersion: "v1", versions: ["v1"], resources: [res("apps", "v1", "deployments", "Deployment", true, ["deploy"])] },
  { name: "autoscaling", preferredVersion: "v1", versions: ["v1"], resources: [res("autoscaling", "v1", "horizontalpodautoscalers", "HorizontalPodAutoscaler", true, ["hpa"])] },
  { name: "cert-manager.io", preferredVersion: "v1", versions: ["v1"], resources: [res("cert-manager.io", "v1", "certificates", "Certificate", true, ["cert"]), res("cert-manager.io", "v1", "issuers", "Issuer")] },
  { name: "authorization.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [res("authorization.k8s.io", "v1", "selfsubjectaccessreviews", "SelfSubjectAccessReview", false, [], ["create"])] },
  { name: "gateway.networking.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [res("gateway.networking.k8s.io", "v1", "httproutes", "HTTPRoute")] },
];

describe("buildRegistry", () => {
  it("gives a shell to pods only, as the lists' s key and their footer do", () => {
    expect(buildRegistry(undefined).kinds.filter((k) => k.features.shell).map((k) => k.kind)).toEqual(["Pod"]);
  });

  it("knows the built-in kinds before discovery answers", () => {
    const reg = buildRegistry(undefined);
    expect(reg.discovered).toBe(false);
    expect(reg.resolve("pods")?.kind).toBe("Pod");
    expect(reg.resolve("customresourcedefinitions")).toBeDefined();
  });

  it("keeps only the built-in kinds the cluster serves, at the version it serves", () => {
    const reg = buildRegistry(groups);
    expect(reg.resolve("statefulsets")).toBeUndefined();
    expect(reg.resolve("hpa")?.version).toBe("v1");
  });

  it("resolves ids, kind names and short names in any case", () => {
    const reg = buildRegistry(groups);
    for (const name of ["pods", "Pod", "po", "PODS"]) expect(reg.resolve(name)?.id).toBe("pods");
    expect(reg.resolve("deploy")?.id).toBe("deployments");
    expect(reg.resolve("certificates.cert-manager.io")?.kind).toBe("Certificate");
    expect(reg.resolve("cert")?.id).toBe("certificates.cert-manager.io");
  });

  it("adds discovered kinds: custom ones to the sidebar, Kubernetes' own only to search", () => {
    const reg = buildRegistry(groups);
    const cert = reg.resolve("certificates.cert-manager.io")!;
    expect(cert.category).toBe("custom");
    expect(cert.inSidebar).toBe(true);
    const ep = reg.resolve("endpoints")!;
    expect(ep.inSidebar).toBe(false);
    expect(reg.resolve("httproutes.gateway.networking.k8s.io")?.category).toBe("network");
  });

  it("knows the VerticalPodAutoscaler as a workload, once the cluster serves it", () => {
    expect(buildRegistry(undefined).resolve("vpa")).toBeUndefined();
    expect(buildRegistry(groups).resolve("vpa")).toBeUndefined();
    const reg = buildRegistry([
      ...groups,
      { name: "autoscaling.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [res("autoscaling.k8s.io", "v1", "verticalpodautoscalers", "VerticalPodAutoscaler", true, ["vpa"]), res("autoscaling.k8s.io", "v1", "verticalpodautoscalercheckpoints", "VerticalPodAutoscalerCheckpoint", true, ["vpacheckpoint"])] },
    ]);
    const vpa = reg.resolve("vpa")!;
    expect(vpa).toMatchObject({ id: "verticalpodautoscalers", builtin: true, category: "workloads", inSidebar: true });
    expect(reg.resolve("verticalpodautoscalers.autoscaling.k8s.io")).toBe(vpa);
    expect(reg.forObject("autoscaling.k8s.io/v1", "VerticalPodAutoscaler")).toBe(vpa);
    // Its checkpoints stay out of the sidebar like Kubernetes' other less common kinds.
    expect(reg.resolve("verticalpodautoscalercheckpoints.autoscaling.k8s.io")?.inSidebar).toBe(false);
  });

  it("knows it from its group when discovery lists groups without their resources", () => {
    const bare = buildRegistry([{ name: "autoscaling.k8s.io", preferredVersion: "v1", versions: ["v1"] }]);
    expect(bare.discovered).toBe(false);
    expect(bare.resolve("vpa")?.version).toBe("v1");
    expect(bare.resolve("pods")).toBeDefined();
  });

  it("marks the kinds the cluster takes new objects of", () => {
    const reg = buildRegistry([
      ...groups,
      { name: "", preferredVersion: "v1", versions: ["v1"], resources: [res("", "v1", "configmaps", "ConfigMap", true, [], ["create", "get", "list"])] },
    ]);
    expect(reg.resolve("configmaps")?.creatable).toBe(true);
    // Discovery says pods can't be created here (no create verb).
    expect(reg.resolve("pods")?.creatable).toBe(false);
    expect(buildRegistry(undefined).resolve("pods")?.creatable).toBe(true);
  });

  it("leaves out subresources and kinds that can't be listed", () => {
    const reg = buildRegistry(groups);
    expect(reg.kinds.some((k) => k.resource.includes("/"))).toBe(false);
    expect(reg.resolve("selfsubjectaccessreviews")).toBeUndefined();
  });

  it("finds an object's kind from apiVersion and kind", () => {
    const reg = buildRegistry(groups);
    expect(reg.forObject("apps/v1", "Deployment")?.id).toBe("deployments");
    expect(reg.forObject("cert-manager.io/v1", "Certificate")?.id).toBe("certificates.cert-manager.io");
    expect(reg.forObject("v1", "Pod")?.id).toBe("pods");
  });

  it("groups custom kinds by API group in the sidebar", () => {
    const sidebar = buildRegistry(groups).sidebar();
    const custom = sidebar.filter((g) => g.category === "custom");
    expect(custom.map((g) => g.group)).toEqual(["cert-manager.io"]);
    expect(custom[0]!.kinds.map((k) => k.kind)).toEqual(["Certificate", "Issuer"]);
    expect(sidebar[0]!.category).toBe("workloads");
  });
});

describe("addresses", () => {
  it("puts namespaced objects under their namespace and cluster-scoped ones directly", () => {
    const reg = buildRegistry(groups);
    expect(objectHref(reg.resolve("pods")!, "shop", "web-1")).toBe("/resources/pods/shop/web-1");
    expect(objectHref(reg.resolve("nodes")!, undefined, "n1")).toBe("/resources/nodes/n1");
    expect(objectHref(reg.resolve("pods")!, "shop", "a b", { tab: "logs" })).toBe("/resources/pods/shop/a%20b?tab=logs");
  });

  it("parses what follows /resources/", () => {
    expect(parseResourcePath("pods")).toEqual({ kindName: "pods" });
    expect(parseResourcePath("nodes/n1")).toEqual({ kindName: "nodes", name: "n1" });
    expect(parseResourcePath("pods/shop/a%20b")).toEqual({ kindName: "pods", namespace: "shop", name: "a b" });
    expect(parseResourcePath("")).toBeUndefined();
    expect(parseResourcePath("a/b/c/d")).toBeUndefined();
  });
});

describe("pluralLabel", () => {
  it("names a discovered kind in the plural, in the Kind's capitals", () => {
    expect(pluralLabel("Addon", "addons")).toBe("Addons");
    expect(pluralLabel("ClusterIssuer", "clusterissuers")).toBe("ClusterIssuers");
    expect(pluralLabel("Policy", "policies")).toBe("Policies");
    expect(pluralLabel("Prometheus", "prometheuses")).toBe("Prometheuses");
    expect(pluralLabel("Endpoints", "endpoints")).toBe("Endpoints");
    expect(pluralLabel("Thing", "xyz")).toBe("Thing");
  });
});

