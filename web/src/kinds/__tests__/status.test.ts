// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { eventTypeText, problemCountLabel, problemExplanation, problemLabel, stateText } from "../status";

describe("state words", () => {
  it("keeps Kubernetes' words as kubectl prints them, and translates KubeGlass's own", () => {
    // A pod's STATUS, phases and node states, in every language.
    for (const w of ["Running", "Pending", "Completed", "Error", "CrashLoopBackOff", "Bound", "NotReady", "Terminating"]) expect(stateText(w)).toBe(w);
    expect(stateText("ScaledDown")).toBe("Scaled to zero");
    // A Deployment short of replicas whose pods don't say since when.
    expect(stateText("ShortOfReplicas")).toBe("Short of replicas");
    expect(stateText("")).toBe("");
  });

  it("says an event's type in words, and an unknown type as the API sends it", () => {
    expect(eventTypeText("Warning")).toBe("Warning");
    expect(eventTypeText("Normal")).toBe("Normal");
    expect(eventTypeText("Custom")).toBe("Custom");
  });
});

describe("problem labels", () => {
  it("names the alert of an AlertFiring problem", () => {
    expect(problemLabel({ tone: "error", state: "KubePodCrashLooping", problem: "AlertFiring" })).toBe("Alert KubePodCrashLooping firing");
  });

  it("counts with the problem's own words when there are some", () => {
    expect(problemCountLabel({ tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop" }, 3)).toBe("3 pods crash-looping");
    expect(problemCountLabel({ tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop" }, 1)).toBe("Crash-looping");
  });

  it("falls back to the label and a count", () => {
    expect(problemCountLabel({ tone: "error", state: "KubePodNotReady", problem: "AlertFiring" }, 2)).toBe("Alert KubePodNotReady firing (2 affected)");
  });
});

describe("problem explanations", () => {
  it("tells a budget that waits for pods from one that never allows a disruption", () => {
    expect(problemExplanation({ tone: "warn", state: "Active", problem: "PDBBlocking" })).toContain("until more pods are ready");
    const never = problemExplanation({ tone: "warn", state: "Active", problem: "PDBNeverAllows" });
    expect(never).toContain("never allows a disruption");
    expect(never).not.toContain("until more pods are ready");
    expect(problemLabel({ tone: "warn", state: "Active", problem: "PDBNeverAllows" })).toBe("Never allows a disruption");
  });

  // Under restartPolicy Never a failed container leaves its pod running
  // when the pod's other containers run on: the pod hasn't stopped.
  it("words a failure for the container, which fits a pod that still runs", () => {
    const failed = problemExplanation({ tone: "error", state: "Running", problem: "Failed" });
    expect(failed).toBe("A container stopped with an error and won't be restarted.");
  });
});
