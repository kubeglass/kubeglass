// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it, vi } from "vitest";

const put = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (orig) => {
  const actual = await orig<{ apiClient: object }>();
  return { ...actual, apiClient: { ...actual.apiClient, put } };
});

import { patchWorkload, setResource, suggestMemory, templateContainers, withContainer } from "@/lib/workload-edit";

// Set image and the container fixes failed whenever the rollout wrote
// status between reading the object and saving it: they sent the whole
// object with the resourceVersion read.
describe("patchWorkload", () => {
  it("sends the change from the object read, to save over status writes", async () => {
    put.mockResolvedValue({ data: { metadata: { name: "api" } } });
    const read = { metadata: { name: "api", resourceVersion: "7" }, spec: { template: { spec: { containers: [{ name: "app", image: "shop:1" }] } } } };
    const edited = withContainer(read, "Deployment", "app", (c) => { c.image = "shop:2"; });
    await patchWorkload({ kind: "Deployment", namespace: "shop", name: "api" }, read, edited, true);
    expect(put).toHaveBeenCalledWith(
      "/api/v1/namespaces/shop/deployments/api/yaml?group=apps&dryRun=true",
      { yaml: JSON.stringify(edited), base: JSON.stringify(read), overwrite: true },
      { cluster: undefined },
    );
  });
});

// A bare pod's bad image could be fixed only in its YAML; its images are the fields a pod may change.
describe("a pod's images", () => {
  it("are its own containers', and the change goes to the pod", async () => {
    put.mockResolvedValue({ data: { metadata: { name: "badimage" } } });
    const pod = { metadata: { name: "badimage", namespace: "shop" }, spec: { initContainers: [{ name: "setup", image: "busybox" }], containers: [{ name: "app", image: "nginx:nope" }] } };
    expect(templateContainers(pod, "Pod").map((c) => `${c.role}:${c.name}`)).toEqual(["main:app", "init:setup"]);
    const edited = withContainer(pod, "Pod", "app", (c) => { c.image = "nginx:alpine"; });
    await patchWorkload({ kind: "Pod", namespace: "shop", name: "badimage" }, pod, edited, false);
    expect(put).toHaveBeenLastCalledWith(
      "/api/v1/namespaces/shop/pods/badimage/yaml",
      { yaml: JSON.stringify(edited), base: JSON.stringify(pod), overwrite: true },
      { cluster: undefined },
    );
  });
});

describe("suggestMemory", () => {
  it("adds half again, rounded up to 64Mi", () => {
    expect(suggestMemory("256Mi")).toBe("384Mi");
    expect(suggestMemory("100Mi")).toBe("192Mi");
  });
  it("rounds to 256Mi from 1Gi up and writes whole gibibytes as Gi", () => {
    expect(suggestMemory("1Gi")).toBe("1536Mi");
    expect(suggestMemory("2Gi")).toBe("3Gi");
  });
  it("starts at 128Mi when nothing is set", () => {
    expect(suggestMemory(undefined)).toBe("128Mi");
    expect(suggestMemory("32Mi")).toBe("128Mi");
  });
});

describe("withContainer", () => {
  const deployment = {
    metadata: { name: "api", resourceVersion: "7" },
    spec: { template: { spec: { containers: [{ name: "app", image: "shop:1", resources: { limits: { memory: "256Mi" } } }, { name: "proxy", image: "envoy" }] } } },
  };
  const cronJob = { spec: { jobTemplate: { spec: { template: { spec: { containers: [{ name: "backup", image: "b:1" }] } } } } } };

  it("changes one container of a copy", () => {
    const edited = withContainer(deployment, "Deployment", "app", (c) => setResource(c, "limits", "memory", "384Mi"));
    expect(templateContainers(edited, "Deployment")[0]?.resources?.limits?.memory).toBe("384Mi");
    expect(templateContainers(deployment, "Deployment")[0]?.resources?.limits?.memory).toBe("256Mi");
    expect(edited.metadata?.resourceVersion).toBe("7");
  });
  it("finds a CronJob's containers under its job template", () => {
    expect(templateContainers(cronJob, "CronJob").map((c) => c.name)).toEqual(["backup"]);
  });
  it("removes a value left empty, and the list once it is empty", () => {
    const edited = withContainer(deployment, "Deployment", "app", (c) => setResource(c, "limits", "memory", " "));
    expect(templateContainers(edited, "Deployment")[0]?.resources).toEqual({});
  });
  it("refuses a container that isn't there", () => {
    expect(() => withContainer(deployment, "Deployment", "nope", () => {})).toThrow();
  });

  // Set image listed only the app containers, and a native sidecar's memory fix edited the app's.
  const withInit = {
    spec: { template: { spec: {
      initContainers: [{ name: "migrate", image: "shop-migrate:1" }, { name: "istio-proxy", image: "proxyv2:1.24", restartPolicy: "Always", resources: { limits: { memory: "128Mi" } } }],
      containers: [{ name: "app", image: "shop:1" }],
    } } },
  };
  it("lists the app containers, then native sidecars, then init containers, each with its role", () => {
    expect(templateContainers(withInit, "Deployment").map((c) => [c.name, c.role])).toEqual([["app", "main"], ["istio-proxy", "sidecar"], ["migrate", "init"]]);
  });
  it("changes an init container or a native sidecar by its name, and only it", () => {
    const edited = withContainer(withInit, "Deployment", "istio-proxy", (c) => setResource(c, "limits", "memory", "256Mi"));
    const spec = (edited.spec as typeof withInit.spec).template.spec;
    expect(spec.initContainers[1]?.resources?.limits?.memory).toBe("256Mi");
    expect(spec.containers[0]).toEqual({ name: "app", image: "shop:1" });
    const migrated = withContainer(withInit, "Deployment", "migrate", (c) => { c.image = "shop-migrate:2"; });
    expect((migrated.spec as typeof withInit.spec).template.spec.initContainers.map((c) => c.image)).toEqual(["shop-migrate:2", "proxyv2:1.24"]);
  });
});
