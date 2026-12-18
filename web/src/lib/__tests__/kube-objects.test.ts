// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { eventsUID, slimKubeList, slimKubeObject } from "@/lib/kube-objects";

describe("slimKubeObject", () => {
  it("removes managedFields without touching the input", () => {
    const obj = { metadata: { name: "nginx", managedFields: [{ manager: "kubectl" }] } };

    const slim = slimKubeObject(obj);

    expect(slim.metadata).toEqual({ name: "nginx" });
    expect(obj.metadata.managedFields).toBeDefined();
  });

  it("removes heavy annotations and keeps the rest", () => {
    const obj = {
      metadata: {
        name: "web",
        annotations: {
          "kubectl.kubernetes.io/last-applied-configuration": "{}",
          "control-plane.alpha.kubernetes.io/leader": "{}",
          "app.kubernetes.io/name": "web",
        },
      },
    };

    expect(slimKubeObject(obj).metadata.annotations).toEqual({ "app.kubernetes.io/name": "web" });
  });

  it("returns the same object when there is nothing to remove", () => {
    const obj = { metadata: { name: "clean", annotations: { team: "a" } } };
    expect(slimKubeObject(obj)).toBe(obj);
  });

  it("ignores objects without usable metadata", () => {
    const noMeta = { kind: "Pod" } as { kind: string; metadata?: unknown };
    const badMeta = { metadata: "invalid" };
    expect(slimKubeObject(noMeta)).toBe(noMeta);
    expect(slimKubeObject(badMeta)).toBe(badMeta);
  });
});

describe("slimKubeList", () => {
  it("slims every item and never drops items", () => {
    const items = Array.from({ length: 5000 }, (_, i) => ({
      metadata: { name: `pod-${i}`, managedFields: [] },
    }));

    const result = slimKubeList(items);

    expect(result).toHaveLength(5000);
    expect(result.every((item) => !("managedFields" in (item.metadata as object)))).toBe(true);
  });
});

describe("eventsUID", () => {
  it("is the object's UID, or a mirror pod's static pod's, as kubectl describe asks for it", () => {
    expect(eventsUID({ kind: "Pod", metadata: { uid: "u1" } })).toBe("u1");
    expect(eventsUID({ kind: "Pod", metadata: { uid: "u1", annotations: { "kubernetes.io/config.mirror": "hash" } } })).toBe("hash");
    expect(eventsUID({ metadata: {} })).toBeUndefined();
    expect(eventsUID(undefined)).toBeUndefined();
  });
});
