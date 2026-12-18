// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it } from "vitest";

import { randomId } from "@/lib/random-id";

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => {
  delete (crypto as { randomUUID?: unknown }).randomUUID;
});

describe("randomId", () => {
  it("is a version-4 UUID", () => {
    expect(randomId()).toMatch(V4);
  });

  // A page over plain HTTP at a name other than localhost isn't a secure context: no crypto.randomUUID.
  it("makes one without crypto.randomUUID, each different", () => {
    Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
    const ids = new Set(Array.from({ length: 100 }, () => randomId()));
    expect(ids.size).toBe(100);
    for (const id of ids) expect(id).toMatch(V4);
  });
});
