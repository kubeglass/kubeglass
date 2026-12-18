// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The demo's Change history listed two more changes in its first answer
 * than in the next one: two Deployments the demo created 6 hours before its
 * clock started sat on the 6h window's start in that millisecond only, so
 * they went at the next refresh, or when Include automatic changes asked
 * again (e2e feature-pages.spec.ts, 3 runs in 20).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { clearDemoCache, getDemoResponse } from "../demo-data";

interface Entry { title: string; resource?: { kind: string; name: string } }

let get: typeof getDemoResponse;
let clear: typeof clearDemoCache;

beforeAll(async () => {
  // The demo's clock starts when its data loads: here, at a moment that stands still.
  vi.useFakeTimers({ now: new Date("2026-10-23T12:00:00Z"), toFake: ["Date"] });
  ({ getDemoResponse: get, clearDemoCache: clear } = await import("../demo-data"));
});
afterAll(() => vi.useRealTimers());

const changes = (query = "") => get<{ data: { entries: Entry[] } }>(`/api/v1/timeline?window=6h&show=changes${query}`).data.entries.map((e) => `${e.resource?.kind} ${e.resource?.name} ${e.title}`);

describe("the demo's Change history", () => {
  it("lists the same changes in the demo clock's first millisecond as after it", () => {
    const first = changes();
    // Asked afresh: the demo keeps each answer.
    clear();
    vi.setSystemTime(Date.now() + 1);
    expect(changes()).toEqual(first);
    expect(first).not.toContain("Deployment api-gateway-canary created");
  });

  it("lists one more with the automatic changes", () => {
    const own = changes();
    expect(changes("&automatic=true")).toHaveLength(own.length + 1);
  });
});
