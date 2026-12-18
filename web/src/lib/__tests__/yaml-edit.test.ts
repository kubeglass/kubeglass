// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api";
import { changedBeyondStatus, dryRunError, editConflictOf, yamlProblem } from "@/lib/yaml-edit";

describe("editConflictOf", () => {
  it("reads the fields, the object now and the edit moved onto it from a 409 edit_conflict", () => {
    const e = new ApiError(409, "Conflict", {
      error: "edit_conflict",
      message: "web changed since you opened it: spec.replicas",
      fields: ["spec.replicas"],
      live: { kind: "Deployment", spec: { replicas: 4 } },
      rebased: { kind: "Deployment", spec: { replicas: 4, paused: true } },
    });
    expect(editConflictOf(e)).toEqual({
      fields: ["spec.replicas"],
      live: "kind: Deployment\nspec:\n  replicas: 4\n",
      rebased: "kind: Deployment\nspec:\n  replicas: 4\n  paused: true\n",
    });
  });

  it("is nothing for another error", () => {
    expect(editConflictOf(new ApiError(409, "Conflict", { error: "conflict", message: "the object has been modified" }))).toBeUndefined();
    expect(editConflictOf(new Error("x"))).toBeUndefined();
  });
});

describe("changedBeyondStatus", () => {
  const base = "metadata:\n  name: web\n  resourceVersion: \"1\"\nspec:\n  replicas: 3\nstatus:\n  readyReplicas: 1\n";
  it("ignores what the API server and controllers write", () => {
    expect(changedBeyondStatus(base, base.replace("\"1\"", "\"2\"").replace("readyReplicas: 1", "readyReplicas: 3"))).toBe(false);
    expect(changedBeyondStatus(base, `${base.replace("  name: web\n", "  name: web\n  generation: 4\n")}`)).toBe(false);
    // A rollout's new revision.
    const revised = (n: number) => base.replace("  name: web\n", `  name: web\n  annotations:\n    deployment.kubernetes.io/revision: "${n}"\n`);
    expect(changedBeyondStatus(revised(3), revised(4))).toBe(false);
  });
  it("sees a change to anything else", () => {
    expect(changedBeyondStatus(base, base.replace("replicas: 3", "replicas: 4"))).toBe(true);
  });
});

describe("yamlProblem", () => {
  it("names the line and column where the YAML stops parsing", () => {
    expect(yamlProblem("a: 1\nb: [1, 2\n")).toMatch(/^Line \d+, column \d+: /);
    expect(yamlProblem("a: 1\n")).toBeUndefined();
  });
});

describe("dryRunError", () => {
  it("keeps Kubernetes' reason apart from the server's message", () => {
    const e = new ApiError(400, "Bad Request", { error: "bad_request", message: "bad request for deployments \"web\"", detail: "json: cannot unmarshal string into Go struct field DeploymentSpec.spec.replicas of type int32" });
    expect(dryRunError(e)).toEqual({ error: "bad request for deployments \"web\"", reason: "json: cannot unmarshal string into Go struct field DeploymentSpec.spec.replicas of type int32" });
    expect(dryRunError(new Error("offline"))).toEqual({ error: "offline", reason: undefined });
  });
});
