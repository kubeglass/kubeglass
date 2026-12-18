// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { load } from "js-yaml";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get, post } }));

import { buildRegistry, setCurrentRegistry } from "@/kinds/registry";
import { ApiError } from "@/lib/api";
import { deleteUndoSnapshot, forRecreate, recreatable, restoreDeleted, type UndoObject, WAIT_FOR_GONE_MS } from "@/lib/undo";

const notFound = () => Promise.reject(new ApiError(404, "Not Found", { error: "not_found", message: "not found" }));

describe("recreatable", () => {
  it("leaves out what can't come back from its YAML", () => {
    expect(recreatable("Namespace", { metadata: { name: "shop" } })).toBe(false);
    expect(recreatable("PersistentVolumeClaim", { metadata: { name: "data" } })).toBe(false);
    // A controller makes a new one.
    expect(recreatable("Pod", { metadata: { name: "web-1", ownerReferences: [{ kind: "ReplicaSet", name: "web-5d", controller: true }] } })).toBe(false);
    expect(recreatable("Job", { metadata: { name: "ticker-1", ownerReferences: [{ kind: "CronJob", name: "ticker", controller: true }] } })).toBe(false);
    // The YAML tab shows a Secret's values redacted.
    expect(recreatable("Secret", { metadata: { name: "db" }, data: { password: "REDACTED" } })).toBe(false);
    // It stays until its finalizers are removed, which may be never, so an undo could only wait.
    expect(recreatable("ConfigMap", { metadata: { name: "stuck", finalizers: ["example.com/hold"] } })).toBe(false);
  });

  // The wait for the object to go (restoreDeleted) covers a finalizer Kubernetes removes by itself.
  it("keeps an object whose finalizers Kubernetes removes by itself", () => {
    expect(recreatable("Service", { metadata: { name: "lb", finalizers: ["service.kubernetes.io/load-balancer-cleanup"] } })).toBe(true);
    expect(recreatable("Service", { metadata: { name: "lb", finalizers: ["service.kubernetes.io/load-balancer-cleanup", "example.com/hold"] } })).toBe(false);
  });

  it("keeps what can", () => {
    expect(recreatable("Pod", { metadata: { name: "debug" } })).toBe(true);
    expect(recreatable("ConfigMap", { metadata: { name: "settings" }, data: { a: "1" } })).toBe(true);
    expect(recreatable("Secret", { metadata: { name: "db" }, data: { password: "aHVudGVyMg==" } })).toBe(true);
    expect(recreatable("Job", { metadata: { name: "migrate" } })).toBe(true);
  });
});

describe("forRecreate", () => {
  it("drops what the API server set and the old Job's selector", () => {
    const job: UndoObject = {
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: { name: "migrate", namespace: "shop", uid: "u1", resourceVersion: "9", creationTimestamp: "x", generation: 1 },
      spec: {
        selector: { matchLabels: { "batch.kubernetes.io/controller-uid": "u1" } },
        template: { metadata: { labels: { "controller-uid": "u1", "batch.kubernetes.io/controller-uid": "u1", "job-name": "migrate", app: "db" } }, spec: { containers: [] } },
      },
      status: { succeeded: 1 },
    };
    const out = forRecreate(job);
    expect(out.metadata).toEqual({ name: "migrate", namespace: "shop" });
    expect(out.status).toBeUndefined();
    expect(out.spec?.selector).toBeUndefined();
    expect((out.spec?.template as { metadata: { labels: Record<string, string> } }).metadata.labels).toEqual({ "job-name": "migrate", app: "db" });
    // The original is left as it was.
    expect(job.metadata?.uid).toBe("u1");
  });

  it("drops a Service's old cluster IP and a pod's debug containers", () => {
    expect(forRecreate({ kind: "Service", metadata: { name: "web" }, spec: { clusterIP: "10.43.0.9", clusterIPs: ["10.43.0.9"], ports: [] } }).spec).toEqual({ ports: [] });
    expect(forRecreate({ kind: "Service", metadata: { name: "db" }, spec: { clusterIP: "None" } }).spec).toEqual({ clusterIP: "None" });
    expect(forRecreate({ kind: "Pod", metadata: { name: "p" }, spec: { containers: [], ephemeralContainers: [{ name: "debugger" }] } }).spec).toEqual({ containers: [] });
  });

  it("keeps no snapshot for what can't be undone", () => {
    expect(deleteUndoSnapshot("Namespace", { kind: "Namespace", metadata: { name: "shop" } })).toBeUndefined();
    expect(deleteUndoSnapshot("ConfigMap", { kind: "ConfigMap", metadata: { name: "c", uid: "u" } })).toBe("kind: ConfigMap\nmetadata:\n  name: c\n");
  });
});

describe("restoreDeleted", () => {
  const path = "/api/v1/namespaces/shop/configmaps/settings";
  const snapshot = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: settings\n  namespace: shop\n";

  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    post.mockResolvedValue({});
  });

  it("creates the object once it's gone, and checks it is there", async () => {
    get.mockImplementationOnce(notFound).mockResolvedValue({ data: { metadata: { name: "settings" } } });
    expect(await restoreDeleted(path, snapshot, "dev")).toEqual({ kind: "restored" });
    expect(post).toHaveBeenCalledWith("/api/v1/apply", { yaml: snapshot }, { retries: 0, cluster: "dev" });
  });

  it("says when it isn't there afterward", async () => {
    get.mockImplementationOnce(notFound).mockResolvedValue({ data: { metadata: { name: "settings", deletionTimestamp: "t" } } });
    expect(await restoreDeleted(path, snapshot, "dev")).toEqual({ kind: "notThere" });
  });

  it("gives up on an object that stays being deleted", async () => {
    get.mockResolvedValue({ data: { metadata: { name: "settings", deletionTimestamp: "t" } } });
    let clock = 0;
    const onWaiting = vi.fn();
    expect(await restoreDeleted(path, snapshot, "dev", { now: () => (clock += WAIT_FOR_GONE_MS), onWaiting })).toEqual({ kind: "stillDeleting", seconds: 90 });
    expect(post).not.toHaveBeenCalled();
  });

  // The garbage collector would delete it again at once.
  it("drops owner references to owners that are gone", async () => {
    setCurrentRegistry(buildRegistry(undefined));
    const owned = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: settings\n  namespace: shop\n  ownerReferences:\n    - apiVersion: apps/v1\n      kind: Deployment\n      name: old\n      uid: u-old\n    - apiVersion: apps/v1\n      kind: Deployment\n      name: web\n      uid: u-web\n";
    get.mockImplementation((p: string) => {
      if (p === path) return get.mock.calls.filter((c) => c[0] === path).length === 1 ? notFound() : Promise.resolve({ data: { metadata: { name: "settings" } } });
      if (p.includes("/deployments/web")) return Promise.resolve({ data: { metadata: { name: "web", uid: "u-web" } } });
      return notFound();
    });
    expect(await restoreDeleted(path, owned, "dev")).toEqual({ kind: "restored" });
    const sent = load((post.mock.calls[0]![1] as { yaml: string }).yaml) as UndoObject;
    expect(sent.metadata?.ownerReferences).toEqual([{ apiVersion: "apps/v1", kind: "Deployment", name: "web", uid: "u-web" }]);
    expect(get).toHaveBeenCalledWith("/api/v1/namespaces/shop/deployments/old?group=apps", expect.anything());
  });
});
