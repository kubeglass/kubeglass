// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { mergeChanges, mergeProblemRows } from "@/hooks/cluster/useNamespacesData";
import type { ProblemRow } from "@/hooks/cluster/useProblems";
import type { ChangeEntry } from "@/hooks/observability/useChanges";
import {
  HEADLAMP_PROJECT_LABEL,
  mergeNamedNamespaces,
  PROJECT_LABEL,
  projectHref,
  projectNameProblem,
  projectOf,
  projectPlan,
  projectsFrom,
} from "@/lib/projects";

const ns = (name: string, labels: Record<string, string> = {}, created = "2026-09-01T00:00:00Z") => ({ metadata: { name, labels, creationTimestamp: created } });

describe("projects", () => {
  it("reads KubeGlass's label first, then Headlamp's", () => {
    expect(projectOf({ [PROJECT_LABEL]: "shop", [HEADLAMP_PROJECT_LABEL]: "store" })).toEqual({ name: "shop", headlamp: false });
    expect(projectOf({ [HEADLAMP_PROJECT_LABEL]: "store" })).toEqual({ name: "store", headlamp: true });
    expect(projectOf({ team: "a" })).toBeUndefined();
    expect(projectOf(undefined)).toBeUndefined();
  });

  it("groups namespaces into projects by name", () => {
    const projects = projectsFrom([
      ns("shop-web", { [PROJECT_LABEL]: "shop" }, "2026-09-03T00:00:00Z"),
      ns("shop-api", { [PROJECT_LABEL]: "shop" }, "2026-09-02T00:00:00Z"),
      ns("shop-db", { [HEADLAMP_PROJECT_LABEL]: "shop" }),
      ns("blog", { [HEADLAMP_PROJECT_LABEL]: "blog" }),
      ns("kube-system"),
    ]);
    expect(projects).toEqual([
      { name: "blog", namespaces: ["blog"], fromHeadlamp: ["blog"], created: "2026-09-01T00:00:00Z" },
      { name: "shop", namespaces: ["shop-api", "shop-db", "shop-web"], fromHeadlamp: ["shop-db"], created: "2026-09-01T00:00:00Z" },
    ]);
  });

  it("takes names a label value can be", () => {
    expect(projectNameProblem("shop.eu_2")).toBeUndefined();
    expect(projectNameProblem("")).toBeDefined();
    expect(projectNameProblem("-shop")).toBeDefined();
    expect(projectNameProblem("a".repeat(64))).toBeDefined();
    expect(projectHref("a b")).toBe("/projects/a%20b");
  });
});

describe("projectPlan", () => {
  it("adds and creates for a new project", () => {
    expect(projectPlan({ name: "shop", current: [], wanted: ["web", "api"], created: ["db"] }))
      .toEqual([{ project: "shop", add: ["api", "web"], create: ["db"] }]);
  });

  it("adds and takes out only what changed", () => {
    expect(projectPlan({ name: "shop", previousName: "shop", current: ["web", "api"], wanted: ["web", "cache"], created: [] }))
      .toEqual([{ project: "shop", remove: ["api"] }, { project: "shop", add: ["cache"] }]);
    expect(projectPlan({ name: "shop", previousName: "shop", current: ["web"], wanted: ["web"], created: [] })).toEqual([]);
  });

  it("takes leaving namespaces out of the old name and moves the rest on a rename", () => {
    expect(projectPlan({ name: "store", previousName: "shop", current: ["web", "api"], wanted: ["web"], created: [] }))
      .toEqual([{ project: "shop", remove: ["api"] }, { project: "store", add: ["web"] }]);
  });

  it("takes every namespace out to remove the project", () => {
    expect(projectPlan({ name: "shop", previousName: "shop", current: ["web", "api"], wanted: [], created: [] }))
      .toEqual([{ project: "shop", remove: ["api", "web"] }]);
  });
});

describe("namespaces read one at a time", () => {
  it("keeps those that came in the order named, and sorts the others by their last answer", () => {
    const failed = new TypeError("Failed to fetch");
    const merged = mergeNamedNamespaces(["web", "secret", "gone", "far", "slow", "api"], [
      { data: { namespace: ns("web") } },
      { data: { status: 403 } },
      { data: { status: 404 } },
      { data: { error: failed } },
      {},
      { data: { namespace: ns("api") } },
    ]);
    expect(merged.read.map((n) => n.metadata.name)).toEqual(["web", "api"]);
    expect(merged).toMatchObject({ refused: ["secret"], missing: ["gone"], failed: ["far"], loading: ["slow"], error: failed });
  });

  it("is still loading a namespace whose first answer isn't there yet", () => {
    expect(mergeNamedNamespaces(["a"], [])).toEqual({ read: [], refused: [], missing: [], failed: [], loading: ["a"], error: null });
  });
});

describe("merging namespaces' lists", () => {
  const problem = (name: string, tone: string, since?: string) => ({ name, kind: "Pod", summary: { tone, ...(since ? { since } : {}) } }) as unknown as ProblemRow;

  it("puts errors first, then the oldest", () => {
    const merged = mergeProblemRows([
      [problem("a", "warn", "2026-10-01T00:00:00Z"), problem("b", "error", "2026-10-02T00:00:00Z")],
      [problem("c", "error", "2026-10-01T00:00:00Z"), problem("d", "warn")],
    ]);
    expect(merged.map((p) => p.name)).toEqual(["c", "b", "a", "d"]);
  });

  it("lists changes newest first, each once", () => {
    const change = (id: number, namespace: string, time: string) => ({ id, namespace, time, kind: "Deployment", name: "web", action: "updated", resource: "deployments" }) as ChangeEntry;
    const merged = mergeChanges([[change(1, "a", "2026-10-01T00:00:00Z"), change(3, "a", "2026-10-03T00:00:00Z")], [change(2, "b", "2026-10-02T00:00:00Z"), change(3, "a", "2026-10-03T00:00:00Z")]]);
    expect(merged.map((c) => c.id)).toEqual([3, 2, 1]);
  });
});
