// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { statusSpans, toneColors } from "../status-colors";

describe("statusSpans", () => {
  it("finds the statuses in a kubectl get pods line, with their tone and cells", () => {
    const line = "notification-svc-8f7e6d5c4-kl012 0/1     CrashLoopBackOff   47         1d";
    expect(statusSpans(line)).toEqual([{ x: line.indexOf("CrashLoopBackOff"), width: 16, tone: "error" }]);
    expect(statusSpans("api-gateway-7b9f4c6d8-xq2lm      1/1     Running            0          3d")).toMatchObject([{ tone: "ok" }]);
    expect(statusSpans("ml-pipeline-runner-qr901 0/1 ContainerCreating 0 5m")).toMatchObject([{ tone: "progress" }]);
  });

  it("matches whole words in their own case only", () => {
    expect(statusSpans("NAME  READY  STATUS  RESTARTS  AGE")).toEqual([]);
    expect(statusSpans("RunningJobs running not-Ready")).toEqual([]);
    // After a colon, as in Init:CrashLoopBackOff, it is its own word.
    expect(statusSpans("Init:CrashLoopBackOff")).toMatchObject([{ x: 5, tone: "error" }]);
  });

  it("paints a container the runtime couldn't create or start red", () => {
    expect(statusSpans("web-1 0/1 RunContainerError 3 1m")).toMatchObject([{ tone: "error" }]);
    expect(statusSpans("web-2 0/1 CreateContainerError 0 1m")).toMatchObject([{ tone: "error" }]);
  });

  it("finds several on one line, the longest word first", () => {
    expect(statusSpans("Running Failed ImagePullBackOff").map((s) => s.tone)).toEqual(["ok", "error", "error"]);
    expect(statusSpans("ErrImagePull")).toMatchObject([{ width: 12 }]);
  });
});

describe("toneColors", () => {
  it("takes the terminal theme's green, yellow and red", () => {
    expect(toneColors({ green: "#0f0", yellow: "#ff0", red: "#f00" })).toEqual({ ok: "#0f0", progress: "#ff0", error: "#f00" });
    expect(toneColors(undefined).ok).toMatch(/^#/);
  });
});
