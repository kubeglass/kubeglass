// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Select all on a long list and Delete removed thousands of objects with
 * one click, and the dialog offered what happens to owned objects for
 * ConfigMaps, which own nothing.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { confirmDelete } = vi.hoisted(() => ({ confirmDelete: vi.fn() }));
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirmDelete }));
const { del, get } = vi.hoisted(() => ({ del: vi.fn(() => Promise.resolve()), get: vi.fn((_path: string, _options?: unknown): Promise<unknown> => Promise.resolve(undefined)) }));
vi.mock("@/lib/api", () => ({ apiClient: { delete: del, get }, P: encodeURIComponent }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { success: vi.fn(), apiError: vi.fn(), loading: vi.fn(() => "reading"), dismiss: vi.fn() } }));

import { kubeToast } from "@/components/notifications/Toast";
import { currentRegistry } from "@/kinds/registry";
import type { Row } from "@/kinds/types";
import { useAppStore } from "@/stores/appStore";

import { deleteObjects } from "../deleteObjects";

const rows = (n: number, ns = "shop"): Row[] =>
  Array.from({ length: n }, (_, i) => ({ obj: { metadata: { name: `cm-${i}`, namespace: ns, uid: `u${i}` } }, summary: { tone: "ok", state: "" } }) as unknown as Row);

const options = () => confirmDelete.mock.calls[0]![0] as { confirmText?: string; deleteOptions: { cascade: boolean }; guard: { clusters: string[] } };

describe("deleteObjects", () => {
  beforeEach(() => {
    confirmDelete.mockReset();
    confirmDelete.mockResolvedValue(null);
    del.mockClear();
    useAppStore.setState({ currentContext: "prod" });
  });

  it("asks to type how many before deleting many", async () => {
    await deleteObjects(currentRegistry().resolve("configmaps")!, rows(3006));
    expect(options().confirmText).toBe("3006");
  });

  // The page's delete offers Undo after the dialog said it couldn't be undone.
  it("says Undo is offered when it is, and that it can't be otherwise", async () => {
    await deleteObjects(currentRegistry().resolve("configmaps")!, rows(1), { undoable: true });
    const asked = () => confirmDelete.mock.calls.at(-1)![0] as { description: string };
    expect(asked().description).toBe("This deletes shop/cm-0. You can undo it for 30 seconds.");
    await deleteObjects(currentRegistry().resolve("configmaps")!, rows(1));
    expect(asked().description).toBe("This deletes shop/cm-0. It can't be undone.");
  });

  it("takes one click for a few", async () => {
    await deleteObjects(currentRegistry().resolve("configmaps")!, rows(3));
    expect(options().confirmText).toBeUndefined();
  });

  it("offers what happens to owned objects only for kinds that own others", async () => {
    await deleteObjects(currentRegistry().resolve("configmaps")!, rows(2));
    expect(options().deleteOptions.cascade).toBe(false);
    confirmDelete.mockClear();
    await deleteObjects(currentRegistry().resolve("deployments")!, rows(2));
    expect(options().deleteOptions.cascade).toBe(true);
  });

  it("deletes on the cluster it asked about, even when the tab is on another by then", async () => {
    confirmDelete.mockImplementation(async () => {
      useAppStore.setState({ currentContext: "staging" });
      return {};
    });
    await deleteObjects(currentRegistry().resolve("configmaps")!, rows(1));
    expect(options().guard.clusters).toEqual(["prod"]);
    expect(del).toHaveBeenCalledWith("/api/v1/namespaces/shop/configmaps/cm-0", { cluster: "prod" });
  });

  // A context name with a space, + or ~ is refused in the cluster header (and one outside Latin-1 can't be sent),
  // so a delete on the cluster the tab still shows names none, as before.
  it("names no cluster when the tab still shows the one it asked about", async () => {
    confirmDelete.mockResolvedValue({});
    await deleteObjects(currentRegistry().resolve("configmaps")!, rows(1));
    expect(options().guard.clusters).toEqual(["prod"]);
    expect(del).toHaveBeenCalledWith("/api/v1/namespaces/shop/configmaps/cm-0", { cluster: undefined });
  });

  // It said "Deleted" and offered an undo for an object that stays until its finalizers are removed.
  describe("of objects their finalizers hold", () => {
    const held = (name: string, ...finalizers: string[]) =>
      ({ obj: { metadata: { name, namespace: "shop", uid: name, finalizers } }, summary: { tone: "ok", state: "" } }) as unknown as Row;
    const asked = () => confirmDelete.mock.calls.at(-1)![0] as { description: string };
    beforeEach(() => {
      confirmDelete.mockResolvedValue({});
      vi.mocked(kubeToast.success).mockClear();
    });

    it("says one stays, Terminating, until they are removed, and names them", async () => {
      await deleteObjects(currentRegistry().resolve("configmaps")!, [held("stuck", "example.com/hold", "example.com/other")], { undoable: true });
      expect(asked().description).toBe("This marks shop/stuck for deletion. It stays, Terminating, until its finalizers are removed: example.com/hold, example.com/other. It can't be undone.");
      expect(kubeToast.success).toHaveBeenCalledWith("Marked shop/stuck for deletion. It stays until its finalizers are removed.");
    });

    it("says how many of several stay", async () => {
      await deleteObjects(currentRegistry().resolve("configmaps")!, [held("a", "example.com/hold"), held("b"), held("c", "example.com/hold")]);
      expect(asked().description).toBe("This deletes shop/a, shop/b, shop/c. It can't be undone. 2 of them have finalizers and stay, Terminating, until those are removed.");
      expect(kubeToast.success).toHaveBeenCalledWith("Deleted 3 objects. Those with finalizers stay until the finalizers are removed.");
    });

    it("says when all of several stay", async () => {
      await deleteObjects(currentRegistry().resolve("configmaps")!, [held("a", "example.com/hold"), held("b", "example.com/hold")]);
      expect(kubeToast.success).toHaveBeenCalledWith("Marked 2 objects for deletion. They stay until their finalizers are removed.");
    });

    // A running Job's pod carries batch.kubernetes.io/job-tracking, and a cloud load balancer's Service
    // service.kubernetes.io/load-balancer-cleanup: Kubernetes removes those itself.
    it("says nothing of finalizers Kubernetes removes by itself", async () => {
      await deleteObjects(currentRegistry().resolve("configmaps")!, [held("lb", "service.kubernetes.io/load-balancer-cleanup")], { undoable: true });
      expect(asked().description).toBe("This deletes shop/lb. You can undo it for 30 seconds.");
      await deleteObjects(currentRegistry().resolve("pods")!, [held("pi-x", "batch.kubernetes.io/job-tracking")]);
      expect(asked().description).toBe("This deletes shop/pi-x. It can't be undone.");
      expect(kubeToast.success).toHaveBeenLastCalledWith("Deleted shop/pi-x");
    });

    // Every CRD carries customresourcecleanup.apiextensions.k8s.io, which goes once its custom resources do.
    it("says nothing of a CRD's own finalizer, or a DRA claim's", async () => {
      const crd = { obj: { metadata: { name: "widgets.example.com", uid: "crd", finalizers: ["customresourcecleanup.apiextensions.k8s.io"] } }, summary: { tone: "ok", state: "" } } as unknown as Row;
      await deleteObjects(currentRegistry().resolve("customresourcedefinitions")!, [crd]);
      expect(asked().description).toBe("This deletes widgets.example.com. It can't be undone.");
      expect(kubeToast.success).toHaveBeenLastCalledWith("Deleted widgets.example.com");
      await deleteObjects(currentRegistry().resolve("configmaps")!, [held("gpu", "resource.kubernetes.io/delete-protection")]);
      expect(asked().description).toBe("This deletes shop/gpu. It can't be undone.");
    });

    // Force delete said a held pod was removed at once.
    it("says a force delete leaves what its finalizers hold", async () => {
      await deleteObjects(currentRegistry().resolve("pods")!, [held("stuck", "example.com/hold")], { force: true });
      expect(asked().description).toContain("without waiting for the containers to stop");
      expect(asked().description).toContain("It stays, Terminating, until its finalizers are removed: example.com/hold.");
      expect(asked().description).not.toContain("at once");
    });

    it("says nothing of finalizers when none has any", async () => {
      await deleteObjects(currentRegistry().resolve("configmaps")!, [held("a")]);
      expect(asked().description).toBe("This deletes shop/a. It can't be undone.");
      expect(kubeToast.success).toHaveBeenCalledWith("Deleted shop/a");
    });
  });

  // Deleting db-1 said "It can't be undone." and nothing of the pod its StatefulSet put back 10 s later.
  describe("of pods a controller replaces", () => {
    const owned = (name: string, kind?: string, owner = "web-5d") =>
      ({ obj: { metadata: { name, namespace: "shop", uid: name, ...(kind ? { ownerReferences: [{ apiVersion: "apps/v1", kind, name: owner, uid: "o", controller: true }] } : {}) } }, summary: { tone: "ok", state: "Running" } }) as unknown as Row;
    const asked = () => confirmDelete.mock.calls.at(-1)![0] as { description: string };
    const pods = () => currentRegistry().resolve("pods")!;

    it("says which controller starts a new pod in its place", async () => {
      await deleteObjects(pods(), [owned("db-1", "StatefulSet", "db")]);
      expect(asked().description).toBe("This deletes shop/db-1. StatefulSet db starts a new pod in its place.");
      await deleteObjects(pods(), [owned("web-5d-x", "ReplicaSet")]);
      expect(asked().description).toBe("This deletes shop/web-5d-x. ReplicaSet web-5d starts a new pod in its place.");
    });

    it("says so for several, and nothing of it for a pod nothing replaces", async () => {
      await deleteObjects(pods(), [owned("a", "ReplicaSet"), owned("b")]);
      expect(asked().description).toBe("This deletes shop/a, shop/b. It can't be undone. Their controllers start new pods in place of those they own.");
      await deleteObjects(pods(), [owned("lone")]);
      expect(asked().description).toBe("This deletes shop/lone. It can't be undone.");
    });
  });

  // Deleting the running pod of a Job with backoffLimit 0 failed the Job 3 seconds later, and the dialog said only
  // "It can't be undone.": the Job controller counts a deleted pod that hadn't succeeded as a failed try.
  describe("of a Job's pods", () => {
    const jobPod = (name: string, job: string, phase = "Running") =>
      ({ obj: { metadata: { name, namespace: "shop", uid: name, ownerReferences: [{ apiVersion: "batch/v1", kind: "Job", name: job, uid: "j", controller: true }] }, status: { phase } }, summary: { tone: "ok", state: phase } }) as unknown as Row;
    const jobIs = (spec: object, status: object = {}) => get.mockResolvedValue({ data: { spec, status } });
    const asked = () => confirmDelete.mock.calls.at(-1)![0] as { description: string };
    const pods = () => currentRegistry().resolve("pods")!;
    beforeEach(() => {
      get.mockReset();
      vi.mocked(kubeToast.loading).mockClear();
      vi.mocked(kubeToast.dismiss).mockClear();
    });

    it("says the Job fails when it has no retries left", async () => {
      jobIs({ backoffLimit: 0 });
      await deleteObjects(pods(), [jobPod("once-x", "once")]);
      expect(get).toHaveBeenCalledWith("/api/v1/namespaces/shop/jobs/once?group=batch", expect.objectContaining({ cluster: undefined }));
      expect(asked().description).toBe("This deletes shop/once-x. It can't be undone. Job once counts it as a failed try and has no retries left, so the Job fails.");
      // Failed pods it hasn't counted yet count too.
      jobIs({ backoffLimit: 2 }, { failed: 1, uncountedTerminatedPods: { failed: ["u"] } });
      await deleteObjects(pods(), [jobPod("once-y", "once", "Pending")]);
      expect(asked().description).toContain("has no retries left, so the Job fails.");
    });

    it("says it starts a new pod while it has retries left", async () => {
      // backoffLimit is 6 when the Job doesn't set it.
      jobIs({}, { failed: 5 });
      await deleteObjects(pods(), [jobPod("pi-x", "pi")]);
      expect(asked().description).toBe("This deletes shop/pi-x. It can't be undone. Job pi counts it as a failed try and starts a new pod.");
    });

    // With a pod failure policy, or podReplacementPolicy Failed, it counts only a pod that ends failed, as the policy says.
    it("says it may count when the Job's policy decides, or the Job can't be read", async () => {
      const may = "This deletes shop/pi-x. It can't be undone. Job pi may count it as a failed try, and fails once it has no retries left.";
      jobIs({ backoffLimit: 0, podFailurePolicy: { rules: [] } });
      await deleteObjects(pods(), [jobPod("pi-x", "pi")]);
      expect(asked().description).toBe(may);
      jobIs({ backoffLimit: 0, podReplacementPolicy: "Failed" });
      await deleteObjects(pods(), [jobPod("pi-x", "pi")]);
      expect(asked().description).toBe(may);
      get.mockRejectedValue(new Error("forbidden"));
      await deleteObjects(pods(), [jobPod("pi-x", "pi")]);
      expect(asked().description).toBe(may);
    });

    it("waits a moment for the Job, not until it answers", async () => {
      vi.useFakeTimers();
      try {
        get.mockReturnValue(new Promise(() => {}));
        const deleting = deleteObjects(pods(), [jobPod("pi-x", "pi")]);
        await vi.advanceTimersByTimeAsync(1500);
        await deleting;
        expect(asked().description).toContain("Job pi may count it as a failed try");
      } finally {
        vi.useRealTimers();
      }
    });

    it("says nothing of it for a finished pod or Job, without reading a finished pod's Job", async () => {
      await deleteObjects(pods(), [jobPod("pi-x", "pi", "Succeeded")]);
      expect(asked().description).toBe("This deletes shop/pi-x. It can't be undone.");
      await deleteObjects(pods(), [jobPod("pi-y", "pi", "Failed")]);
      expect(get).not.toHaveBeenCalled();
      jobIs({ backoffLimit: 0 }, { conditions: [{ type: "Complete", status: "True" }] });
      await deleteObjects(pods(), [jobPod("pi-z", "pi")]);
      expect(asked().description).toBe("This deletes shop/pi-z. It can't be undone.");
    });

    it("says so for several, reading each Job once", async () => {
      jobIs({ backoffLimit: 2 });
      await deleteObjects(pods(), [jobPod("pi-x", "pi"), jobPod("pi-y", "pi"), jobPod("pi-z", "pi", "Succeeded")]);
      expect(asked().description).toBe("This deletes shop/pi-x, shop/pi-y, shop/pi-z. It can't be undone. A Job counts each of its pods deleted here that hadn't finished as a failed try, and fails once it has no retries left.");
      expect(get).toHaveBeenCalledTimes(1);
    });

    // It said each Job "counts" them where one pod of a Job with a pod failure policy got "may".
    it("says the Jobs may count them when one's policy decides, or one can't be read", async () => {
      const may = "A Job may count each of its pods deleted here that hadn't finished as a failed try, and fails once it has no retries left.";
      get.mockImplementation((path: string) => Promise.resolve({ data: { spec: path.includes("/jobs/pi?") ? { podFailurePolicy: { rules: [] } } : {} } }));
      await deleteObjects(pods(), [jobPod("pi-x", "pi"), jobPod("once-x", "once")]);
      expect(asked().description).toContain(may);
      get.mockImplementation((path: string) => (path.includes("/jobs/pi?") ? Promise.reject(new Error("forbidden")) : Promise.resolve({ data: { spec: {} } })));
      await deleteObjects(pods(), [jobPod("pi-x", "pi"), jobPod("once-x", "once")]);
      expect(asked().description).toContain(may);
      // Pods of finished Jobs only: nothing of it.
      get.mockResolvedValue({ data: { spec: {}, status: { conditions: [{ type: "Failed", status: "True" }] } } });
      await deleteObjects(pods(), [jobPod("pi-x", "pi"), jobPod("once-x", "once")]);
      expect(asked().description).toBe("This deletes shop/pi-x, shop/once-x. It can't be undone.");
    });

    // A Delete did nothing visible while the Job was read, and a second one read it again and opened a second dialog.
    it("says it is getting the delete ready while the Job takes a moment, and opens one dialog", async () => {
      vi.useFakeTimers();
      try {
        let answer!: (v: unknown) => void;
        get.mockReturnValue(new Promise((r) => { answer = r; }));
        const first = deleteObjects(pods(), [jobPod("pi-x", "pi")]);
        await vi.advanceTimersByTimeAsync(400);
        expect(kubeToast.loading).toHaveBeenCalledWith("Getting the delete of shop/pi-x ready…");
        // Another Delete meanwhile, of anything, opens nothing and reads nothing.
        expect(await deleteObjects(pods(), [jobPod("pi-y", "pi")])).toBe(false);
        expect(await deleteObjects(currentRegistry().resolve("configmaps")!, rows(1))).toBe(false);
        expect(get).toHaveBeenCalledTimes(1);
        answer({ data: { spec: {} } });
        await vi.advanceTimersByTimeAsync(10);
        await first;
        expect(kubeToast.dismiss).toHaveBeenCalledWith("reading");
        expect(confirmDelete).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("says it on a force delete too", async () => {
      jobIs({ backoffLimit: 0 });
      await deleteObjects(pods(), [jobPod("once-x", "once")], { force: true });
      expect(asked().description).toMatch(/until the node notices\. Job once counts it as a failed try and has no retries left, so the Job fails\.$/);
    });
  });

  // Select all, Delete on 1,000 ConfigMaps sent every request at once into KubeGlass's own rate limit: 331 of 600 failed.
  it("deletes many a few at a time, and says how far it has got", async () => {
    vi.useFakeTimers();
    try {
      confirmDelete.mockResolvedValue({});
      let inFlight = 0;
      let most = 0;
      del.mockImplementation(async () => {
        most = Math.max(most, ++inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
      });
      const going = deleteObjects(currentRegistry().resolve("configmaps")!, rows(300));
      let done = false;
      void going.then(() => { done = true; });
      for (let i = 0; i < 100 && !done; i++) await vi.advanceTimersByTimeAsync(100);
      await expect(going).resolves.toBe(true);
      expect(del).toHaveBeenCalledTimes(300);
      expect(most).toBeLessThanOrEqual(4);
      expect(vi.mocked(kubeToast.loading).mock.calls.some(([text]) => /^Deleted \d+ of 300 objects…$/.test(text))).toBe(true);
      expect(kubeToast.success).toHaveBeenLastCalledWith("Deleted 300 objects");
    } finally {
      vi.useRealTimers();
      del.mockImplementation(() => Promise.resolve());
    }
  });

  it("deletes a row of another cluster on that cluster", async () => {
    confirmDelete.mockResolvedValue({});
    await deleteObjects(currentRegistry().resolve("configmaps")!, [{ ...rows(1)[0]!, cluster: "eu" }]);
    expect(options().guard.clusters).toEqual(["eu"]);
    expect(del).toHaveBeenCalledWith("/api/v1/namespaces/shop/configmaps/cm-0", { cluster: "eu" });
  });
});
