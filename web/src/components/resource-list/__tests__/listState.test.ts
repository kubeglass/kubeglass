// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { Row } from "@/kinds/types";
import { applyEvents, applySnapshot } from "@/kinds/useObjects";

import { rowText, rowTextCache, sortRows } from "../listState";

const row = (name: string, extra: Partial<Row> & { ns?: string; labels?: Record<string, string>; created?: string } = {}): Row => ({
  obj: { metadata: { name, namespace: extra.ns ?? "default", uid: `uid-${name}`, labels: extra.labels, creationTimestamp: extra.created } },
  summary: extra.summary,
});

describe("sortRows", () => {
  const rows = [
    row("b", { created: "2026-01-02T00:00:00Z", summary: { tone: "ok", state: "Running" } }),
    row("a10", { created: "2026-01-03T00:00:00Z", summary: { tone: "error", state: "Failed" } }),
    row("a2", { created: "2026-01-01T00:00:00Z" }),
  ];
  const names = (sort: Parameters<typeof sortRows>[1]) => sortRows(rows, sort, []).map((r) => r.obj.metadata.name);

  it("sorts names naturally", () => {
    expect(names({ column: "name", dir: "asc" })).toEqual(["a2", "a10", "b"]);
    expect(names({ column: "name", dir: "desc" })).toEqual(["b", "a10", "a2"]);
  });

  it("puts the worst status first when sorting status descending, unknown last", () => {
    expect(names({ column: "status", dir: "desc" })).toEqual(["a10", "b", "a2"]);
  });

  it("sorts age newest first ascending", () => {
    expect(names({ column: "age", dir: "asc" })).toEqual(["a10", "b", "a2"]);
  });
});

describe("watch events", () => {
  const list = { rows: [row("a"), row("b")] };

  it("adds, replaces and removes rows by uid", () => {
    const next = applyEvents(list, [
      { eventType: "MODIFIED", object: { metadata: { name: "a", namespace: "default", uid: "uid-a", labels: { v: "2" } } }, summary: { tone: "warn", state: "Degraded" } },
      { eventType: "ADDED", object: { metadata: { name: "c", namespace: "default", uid: "uid-c" } } },
      { eventType: "DELETED", object: { metadata: { name: "b", namespace: "default", uid: "uid-b" } } },
    ]);
    expect(next.rows.map((r) => r.obj.metadata.name)).toEqual(["a", "c"]);
    expect(next.rows[0]!.summary?.state).toBe("Degraded");
    expect(next.rows[0]!.obj.metadata.labels).toEqual({ v: "2" });
  });

  it("returns the same list when nothing happened", () => {
    expect(applyEvents(list, [])).toBe(list);
  });

  it("replaces the list with a snapshot and keeps printer cells by uid", () => {
    const withCells = { rows: [{ ...row("a"), cells: ["x"] }], columns: [{ name: "X", type: "string" }] };
    const next = applySnapshot(withCells, [{ metadata: { name: "a", namespace: "default", uid: "uid-a" } }], { "uid-a": { tone: "ok", state: "Ready" } });
    expect(next.rows[0]!.cells).toEqual(["x"]);
    expect(next.rows[0]!.summary?.state).toBe("Ready");
    expect(next.columns).toEqual(withCells.columns);
  });

  it("keeps a row from before a snapshot when its object and summary are unchanged", () => {
    const at = (rv: string, state = "Ready"): Row => ({ obj: { metadata: { name: "a", namespace: "default", uid: "uid-a", resourceVersion: rv } }, summary: { tone: "ok", state } });
    const before = { rows: [at("1")] };
    const same = applySnapshot(before, [{ metadata: { name: "a", namespace: "default", uid: "uid-a", resourceVersion: "1" } }], { "uid-a": { tone: "ok", state: "Ready" } });
    expect(same.rows[0]).toBe(before.rows[0]);
    const newer = applySnapshot(before, [{ metadata: { name: "a", namespace: "default", uid: "uid-a", resourceVersion: "2" } }], { "uid-a": { tone: "ok", state: "Ready" } });
    expect(newer.rows[0]).not.toBe(before.rows[0]);
    const restated = applySnapshot(before, [{ metadata: { name: "a", namespace: "default", uid: "uid-a", resourceVersion: "1" } }], { "uid-a": { tone: "warn", state: "Degraded" } });
    expect(restated.rows[0]!.summary?.state).toBe("Degraded");
  });
});

describe("rowTextCache", () => {
  it("returns rowText and works it out once per row", () => {
    const a = row("web-1", { summary: { tone: "ok", state: "Running" } });
    let calls = 0;
    const textOf = rowTextCache([{ id: "x", header: () => "X", cell: () => null, text: () => { calls += 1; return "Extra"; } }]);
    expect(textOf(a)).toBe(rowText(a, [{ id: "x", header: () => "X", cell: () => null, text: () => "Extra" }]));
    textOf(a);
    expect(calls).toBe(1);
  });
});
