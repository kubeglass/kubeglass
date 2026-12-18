// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { getClusterDisplayName } from "../terminal-utils";

// getClusterDisplayName
describe("getClusterDisplayName", () => {
  it("strips AWS EKS ARN prefix", () => {
    expect(getClusterDisplayName("arn:aws:eks:us-east-1:123456789012:cluster/my-eks")).toBe(
      "my-eks",
    );
  });

  it("strips GKE prefix", () => {
    expect(getClusterDisplayName("gke_my-project_us-central1-a_my-gke")).toBe("my-gke");
  });

  it("strips DigitalOcean prefix", () => {
    expect(getClusterDisplayName("do-nyc1-my-do-cluster")).toBe("my-do");
  });

  it("strips -cluster suffix", () => {
    expect(getClusterDisplayName("production-cluster")).toBe("production");
  });

  it("strips cluster- prefix", () => {
    expect(getClusterDisplayName("cluster-staging")).toBe("staging");
  });

  it("applies multiple transformations", () => {
    // cluster- prefix AND -cluster suffix on the same name
    expect(getClusterDisplayName("cluster-dev-cluster")).toBe("dev");
  });

  it("truncates names longer than 20 characters", () => {
    const longName = "this-is-a-very-long-cluster-name";
    const display = getClusterDisplayName(longName);
    expect(display.length).toBeLessThanOrEqual(20);
    expect(display).toContain("…");
  });

  it("does not truncate names at exactly 20 characters", () => {
    // 20 chars exactly  (after suffix strip: "12345678901234567890" = 20)
    const name = "12345678901234567890";
    expect(getClusterDisplayName(name)).toBe(name);
  });

  it("returns remaining name after suffix strip", () => {
    // "cluster-cluster" -> strip "-cluster" suffix -> "cluster" (no prefix match) -> "cluster"
    expect(getClusterDisplayName("cluster-cluster")).toBe("cluster");
  });

  it("returns empty string for empty input", () => {
    expect(getClusterDisplayName("")).toBe("");
  });

  it("falls back to original contextName when stripping produces empty", () => {
    // After all strips, if name is empty, we get `name || contextName`
    // An input like "do-x-" -> strip /^do-[^-]+-/ -> "" -> fallback to original
    expect(getClusterDisplayName("do-x-")).toBe("do-x-");
  });

  it("passes through plain names unchanged", () => {
    expect(getClusterDisplayName("minikube")).toBe("minikube");
  });
});
