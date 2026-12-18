// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { load } from "js-yaml";
import { describe, expect, it, vi } from "vitest";

import type { ProblemRow } from "@/hooks/cluster/useProblems";
import { currentRegistry } from "@/kinds/registry";
import type { Column, Row } from "@/kinds/types";

import { exportCsv, listYaml, sortsDescFirst, withRootCause } from "../listHelpers";
import { namespaceFavorites } from "../namespaceFavorites";

const col = (id: string, align?: "end"): Column => ({ id, header: () => id, cell: () => null, align });

describe("sortsDescFirst", () => {
  const columns = [col("restarts", "end"), col("cpu", "end"), col("upToDate", "end"), col("lastSchedule", "end"), col("node")];
  it("starts numbers and status highest first, dates and text lowest first", () => {
    expect(sortsDescFirst("status", columns)).toBe(true);
    expect(sortsDescFirst("restarts", columns)).toBe(true);
    expect(sortsDescFirst("cpu", columns)).toBe(true);
    expect(sortsDescFirst("upToDate", columns)).toBe(true);
    expect(sortsDescFirst("lastSchedule", columns)).toBe(false);
    expect(sortsDescFirst("node", columns)).toBe(false);
    expect(sortsDescFirst("name", columns)).toBe(false);
  });
});

describe("withRootCause", () => {
  const deploy = (name: string, uid: string): Row => ({
    obj: { metadata: { name, namespace: "shop", uid } },
    summary: { tone: "error", state: "Degraded", ready: "0/2", problem: "Unavailable", message: "Deployment does not have minimum availability." },
  });
  const problem = (uid: string, owner: boolean): ProblemRow => ({
    group: "apps", version: "v1", resource: "deployments", kind: "Deployment", namespace: "shop", name: uid === "u1" ? "web" : "other", uid,
    summary: { tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop", container: "app", message: "back-off 5m0s", since: "2026-10-03T12:00:00Z" },
    count: 2, ...(owner ? { owner: { group: "apps", kind: "Deployment", name: "web" }, from: { kind: "Pod", name: "web-abc" } } : {}),
  });

  it("gives a workload its pods' problem, as the Overview does", () => {
    const rows = [deploy("web", "u1"), deploy("api", "u2")];
    const out = withRootCause(rows, [problem("u1", true)], "Deployment")!;
    expect(out[0]!.summary).toMatchObject({ problem: "CrashLoop", container: "app", state: "Degraded", tone: "error", since: "2026-10-03T12:00:00Z" });
    expect(out[0]!.ownedProblems).toBe(2);
    expect(out[1]).toBe(rows[1]);
  });

  it("leaves a workload's own problem alone, and the same rows when nothing changes", () => {
    const rows = [deploy("web", "u1")];
    expect(withRootCause(rows, [problem("u1", false)], "Deployment")).toBe(rows);
    expect(withRootCause(rows, undefined, "Deployment")).toBe(rows);
  });
});

describe("exportCsv", () => {
  it("starts the file with a byte order mark, so Excel reads it as UTF-8", async () => {
    let blob: Blob | undefined;
    const created = vi.spyOn(URL, "createObjectURL").mockImplementation((b) => { blob = b as Blob; return "blob:x"; });
    const revoked = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const kind = currentRegistry().resolve("deployments")!;
    exportCsv(kind, [{ obj: { metadata: { name: "Größe", namespace: "shop" } } }], { namespace: true, status: false, columns: [], data: {} });
    const bytes = new Uint8Array(await blob!.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes)).toContain('"Größe","shop"');
    created.mockRestore();
    revoked.mockRestore();
  });
});

describe("listYaml", () => {
  it("writes the objects as a List with their apiVersion and kind", () => {
    const kind = currentRegistry().resolve("deployments")!;
    const doc = load(listYaml(kind, [{ obj: { metadata: { name: "web", namespace: "shop" }, spec: { replicas: 2 } } }])) as { kind: string; items: { apiVersion: string; kind: string; metadata: { name: string } }[] };
    expect(doc.kind).toBe("List");
    expect(doc.items[0]).toMatchObject({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web" } });
  });

  it("leaves a Secret's blanked values out, so applying the file doesn't empty it, and says so", () => {
    const kind = currentRegistry().resolve("secrets")!;
    const text = listYaml(kind, [{ obj: { metadata: { name: "db", namespace: "shop" }, type: "Opaque", data: { password: "" }, stringData: { user: "" } } }]);
    expect(text.startsWith("# The Secrets' values are left out")).toBe(true);
    const doc = load(text) as { items: Record<string, unknown>[] };
    expect(doc.items[0]).toMatchObject({ apiVersion: "v1", kind: "Secret", type: "Opaque", metadata: { name: "db" } });
    expect(doc.items[0]).not.toHaveProperty("data");
    expect(doc.items[0]).not.toHaveProperty("stringData");
  });
});

describe("namespaceFavorites", () => {
  it("puts the starred first, then the last used, nine at most, each once", () => {
    const recent = ["b", "a", "c", "d", "e", "f", "g", "h", "i", "j"];
    expect(namespaceFavorites(["a", "z"], recent)).toEqual(["a", "z", "b", "c", "d", "e", "f", "g", "h"]);
  });

  it("leaves out namespaces the cluster doesn't have", () => {
    expect(namespaceFavorites(["gone"], ["shop", "all"], new Set(["shop"]))).toEqual(["shop"]);
  });
});
