// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { getKindIcon, kindIconMap } from "../kindMappings";

// kindIconMap - completeness
describe("kindIconMap", () => {
  it("maps all expected Kubernetes resource kinds", () => {
    const expectedKinds = [
      "pod",
      "deployment",
      "replicaset",
      "statefulset",
      "daemonset",
      "job",
      "cronjob",
      "service",
      "ingress",
      "endpoint",
      "endpoints",
      "networkpolicy",
      "persistentvolumeclaim",
      "persistentvolume",
      "storageclass",
      "configmap",
      "secret",
      "serviceaccount",
      "node",
      "namespace",
      "role",
      "clusterrole",
      "rolebinding",
      "clusterrolebinding",
    ];

    for (const kind of expectedKinds) {
      expect(kindIconMap).toHaveProperty(kind);
    }
  });

  it("has 24 mapped kinds", () => {
    expect(Object.keys(kindIconMap)).toHaveLength(24);
  });

  it("all values are valid React components", () => {
    for (const [, icon] of Object.entries(kindIconMap)) {
      // Lucide icons are forwardRef objects with a $$typeof symbol.
      expect(icon).toBeTruthy();
      expect(typeof icon === "function" || typeof icon === "object").toBe(true);
    }
  });

  it("uses only lowercase keys", () => {
    for (const key of Object.keys(kindIconMap)) {
      expect(key).toBe(key.toLowerCase());
    }
  });
});

// getKindIcon
describe("getKindIcon", () => {
  it("returns an icon for 'pod'", () => {
    const icon = getKindIcon("pod");
    expect(icon).toBeDefined();
    expect(icon).toBeTruthy();
  });

  it("returns an icon for 'deployment'", () => {
    expect(getKindIcon("deployment")).toBeDefined();
  });

  it("returns undefined for unknown kinds", () => {
    expect(getKindIcon("unknownresource")).toBeUndefined();
  });

  it("returns undefined for empty string", () => {
    expect(getKindIcon("")).toBeUndefined();
  });

  it("is case-sensitive (uppercase returns undefined)", () => {
    expect(getKindIcon("Pod")).toBeUndefined();
    expect(getKindIcon("DEPLOYMENT")).toBeUndefined();
  });

  it("returns the same icon as direct map access", () => {
    expect(getKindIcon("pod")).toBe(kindIconMap.pod);
    expect(getKindIcon("secret")).toBe(kindIconMap.secret);
  });
});
