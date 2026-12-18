// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { fixesFor, type FixSubject } from "@/components/problems/FixActions";
import type { ChangeEntry } from "@/hooks/observability/useChanges";

const change: ChangeEntry = { id: 9, time: "2026-10-05T10:00:00Z", action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "shop", name: "api", revertible: true };

function subject(problem: string, extra: Partial<FixSubject> = {}): FixSubject {
  return { kind: "Deployment", group: "apps", namespace: "shop", name: "api", summary: { tone: "error", state: problem, problem, container: "app" }, ...extra };
}

describe("fixesFor", () => {
  it("offers reverting the change before the problem first", () => {
    const fixes = fixesFor(subject("CrashLoop", { change }), false);
    expect(fixes.map((f) => f.type)).toEqual(["revert"]);
  });
  it("leaves out changes that can't be or were already reverted", () => {
    expect(fixesFor(subject("CrashLoop", { change: { ...change, reverted: true } }), false)).toEqual([]);
    expect(fixesFor(subject("CrashLoop", { change: { ...change, revertible: false, noRevert: "secret" } }), false)).toEqual([]);
  });
  it("gives an OOM-killed container of a pod's workload more memory", () => {
    const fixes = fixesFor(subject("OOMKilled", { kind: "Pod", group: "", name: "api-7d9-abc", owner: { kind: "Deployment", name: "api" } }), false);
    expect(fixes).toEqual([expect.objectContaining({ type: "container", fix: "memory", target: { kind: "Deployment", namespace: "shop", name: "api" }, container: "app" })]);
  });
  it("can't change a pod that no workload owns", () => {
    expect(fixesFor(subject("OOMKilled", { kind: "Pod", name: "debug" }), false)).toEqual([]);
  });
  // A pod's image is a field it may change, as kubectl set image pod/badimage does.
  it("changes the image of a pod that no workload owns, on the pod", () => {
    expect(fixesFor(subject("ImagePull", { kind: "Pod", group: "", name: "badimage" }), false))
      .toEqual([expect.objectContaining({ type: "container", fix: "image", target: { kind: "Pod", namespace: "shop", name: "badimage" }, container: "app" })]);
    // As a pod's page gives it: its owner is itself.
    expect(fixesFor(subject("ImagePull", { kind: "Pod", group: "", name: "badimage", owner: { kind: "Pod", name: "badimage" } }), false))
      .toEqual([expect.objectContaining({ type: "container", fix: "image", target: { kind: "Pod", namespace: "shop", name: "badimage" } })]);
  });
  it("asks for less only when no node has room", () => {
    const tight = subject("Unschedulable", { summary: { tone: "error", state: "Pending", problem: "Unschedulable", message: "0/3 nodes are available: 3 Insufficient memory." } });
    expect(fixesFor(tight, false).map((f) => f.type === "container" && f.fix)).toEqual(["requests"]);
    const tainted = subject("Unschedulable", { summary: { tone: "error", state: "Pending", problem: "Unschedulable", message: "0/3 nodes are available: 3 node(s) had untolerated taint." } });
    expect(fixesFor(tainted, false)).toEqual([]);
  });
  it("offers another image when an image won't pull, and a rollback once there is a revision to go back to", () => {
    expect(fixesFor(subject("ImagePull"), false).map((f) => f.type)).toEqual(["container"]);
    expect(fixesFor(subject("ImagePull", { revision: 4 }), false).map((f) => f.type)).toEqual(["container", "rollback"]);
    expect(fixesFor(subject("RolloutStuck"), false).map((f) => f.type)).toEqual(["rollback"]);
  });
  it("runs a failing CronJob again", () => {
    expect(fixesFor(subject("CronJobFailing", { kind: "CronJob", group: "batch", name: "backup" }), false)).toEqual([{ type: "run", target: { kind: "CronJob", namespace: "shop", name: "backup" } }]);
  });
  it("debugs a crash-looping pod, or the one a workload's crash loop is from", () => {
    expect(fixesFor(subject("CrashLoop", { kind: "Pod", group: "", name: "api-7d9-abc" }), false)).toEqual([{ type: "debug", namespace: "shop", pod: "api-7d9-abc", container: "app" }]);
    const fromPod = fixesFor(subject("CrashLoop", { change, from: { kind: "Pod", name: "api-7d9-abc" } }), false);
    expect(fromPod.map((f) => f.type)).toEqual(["revert", "debug"]);
    // Without a pod to add it to there is none.
    expect(fixesFor(subject("CrashLoop"), false)).toEqual([]);
  });
  it("debugs an unready pod whose image has no shell", () => {
    const pod = { kind: "Pod", group: "", name: "api-7d9-abc" };
    expect(fixesFor(subject("NotReady", { ...pod, image: "gcr.io/distroless/static-debian12:nonroot" }), false).map((f) => f.type)).toEqual(["debug"]);
    expect(fixesFor(subject("NotReady", { ...pod, image: "nginx:1.27" }), false)).toEqual([]);
    expect(fixesFor(subject("CrashLoop", { ...pod, image: "gcr.io/distroless/static" }), true)).toEqual([]);
  });
  it("offers nothing in read-only mode", () => {
    expect(fixesFor(subject("OOMKilled", { change }), true)).toEqual([]);
  });
});
