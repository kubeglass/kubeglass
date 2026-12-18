// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { demoAuditEventsFor } from "../audit";

describe("demo audit log", () => {
  it("has changes made with Act As, on other clusters and to KubeGlass itself", () => {
    const { events, total } = demoAuditEventsFor("");
    expect(total).toBe(events.length);
    expect(events.some((e) => e.ActAsUser && e.ActAsGroups?.length)).toBe(true);
    expect(new Set(events.map((e) => e.Context)).size).toBeGreaterThanOrEqual(3);
    expect(events.some((e) => e.Context === "")).toBe(true);
    // Oldest first, as the ring returns them: by sequence, and so by time.
    expect(events.map((e) => e.seq)).toEqual([...events.map((e) => e.seq)].sort((a, b) => a - b));
    const times = events.map((e) => Date.parse(e.timestamp));
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it("filters as the server does, before it cuts to the limit", () => {
    const all = demoAuditEventsFor("").events;
    const deletes = demoAuditEventsFor("action=delete,drain");
    expect(deletes.events.length).toBeGreaterThan(0);
    expect(deletes.events.every((e) => e.Action === "delete" || e.Action === "drain")).toBe(true);

    // A cluster's changes, with those to KubeGlass itself, which are on none.
    const prod = demoAuditEventsFor("context=shopkube-prod-us-east-1").events;
    expect(prod.every((e) => e.Context === "shopkube-prod-us-east-1" || e.Context === "")).toBe(true);
    expect(prod.some((e) => e.Context === "")).toBe(true);
    expect(prod.length).toBeLessThan(all.length);

    // The search finds either name of a change made with Act As.
    const actedAs = all.find((e) => e.ActAsUser)!;
    expect(demoAuditEventsFor(`q=${encodeURIComponent(actedAs.ActAsUser!)}`).events.map((e) => e.seq)).toContain(actedAs.seq);
    const words = demoAuditEventsFor("q=restart+production").events;
    expect(words.length).toBeGreaterThan(0);
    expect(words.every((e) => e.Action === "restart" && e.Namespace === "production")).toBe(true);
    expect(demoAuditEventsFor("user=dev@").events.every((e) => e.UserID.includes("dev@"))).toBe(true);
    expect(demoAuditEventsFor("result=denied").events.every((e) => e.Result === "denied")).toBe(true);

    // The newest that match, and how many match in all; before= pages back.
    const page = demoAuditEventsFor("limit=3");
    expect(page.events.map((e) => e.seq)).toEqual(all.slice(-3).map((e) => e.seq));
    expect(page.total).toBe(all.length);
    const older = demoAuditEventsFor(`limit=3&before=${page.events[0]!.seq}`);
    expect(older.events.map((e) => e.seq)).toEqual(all.slice(-6, -3).map((e) => e.seq));
    expect(older.total).toBe(all.length - 3);
  });
});
