// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { parseSelectorString, requirementsMatch, selectorMatches, selectorString } from "@/lib/selector";

describe("selectorMatches", () => {
  const labels = { app: "web", tier: "front" };

  it("matches a Service-style label map", () => {
    expect(selectorMatches({ app: "web" }, labels)).toBe(true);
    expect(selectorMatches({ app: "api" }, labels)).toBe(false);
  });

  it("matches matchLabels and every expression operator", () => {
    expect(selectorMatches({ matchLabels: { app: "web" }, matchExpressions: [{ key: "tier", operator: "In", values: ["front", "edge"] }] }, labels)).toBe(true);
    expect(selectorMatches({ matchExpressions: [{ key: "tier", operator: "NotIn", values: ["front"] }] }, labels)).toBe(false);
    expect(selectorMatches({ matchExpressions: [{ key: "app", operator: "Exists" }] }, labels)).toBe(true);
    expect(selectorMatches({ matchExpressions: [{ key: "canary", operator: "DoesNotExist" }] }, labels)).toBe(true);
    expect(selectorMatches({ matchExpressions: [{ key: "app", operator: "Gt", values: ["1"] }] }, labels)).toBe(false);
  });

  it("selects nothing without terms", () => {
    expect(selectorMatches({}, labels)).toBe(false);
    expect(selectorMatches({ matchLabels: {} }, labels)).toBe(false);
    expect(selectorMatches(undefined, labels)).toBe(false);
  });
});

describe("selectorString", () => {
  it("writes the API's labelSelector syntax", () => {
    expect(selectorString({ matchLabels: { app: "web", tier: "front" } })).toBe("app=web,tier=front");
    expect(selectorString({
      matchLabels: { app: "web" },
      matchExpressions: [
        { key: "env", operator: "In", values: ["prod", "staging"] },
        { key: "canary", operator: "NotIn", values: ["true"] },
        { key: "team", operator: "Exists" },
        { key: "legacy", operator: "DoesNotExist" },
      ],
    })).toBe("app=web,env in (prod,staging),canary notin (true),team,!legacy");
  });

  it("is undefined for a selector that selects nothing or can't be written", () => {
    expect(selectorString(undefined)).toBeUndefined();
    expect(selectorString({})).toBeUndefined();
    expect(selectorString({ matchExpressions: [{ key: "a", operator: "Gt", values: ["1"] }] })).toBeUndefined();
  });
});

describe("parseSelectorString and requirementsMatch", () => {
  const match = (selector: string, labels: Record<string, string>) => {
    const parsed = parseSelectorString(selector);
    if ("error" in parsed) throw new Error(parsed.error);
    return requirementsMatch(parsed.requirements, labels);
  };

  it("matches as the API server does", () => {
    const labels = { app: "web", tier: "front", replicas: "3" };
    expect(match("app=web", labels)).toBe(true);
    expect(match("app==web,tier!=back", labels)).toBe(true);
    expect(match("app in (api, web)", labels)).toBe(true);
    expect(match("app notin (web)", labels)).toBe(false);
    expect(match("!canary,tier", labels)).toBe(true);
    expect(match("canary", labels)).toBe(false);
    expect(match("replicas>2,replicas<4", labels)).toBe(true);
    expect(match("missing!=x", labels)).toBe(true);
  });

  it("writes the selector out plainly and names the requirement that isn't valid", () => {
    expect(parseSelectorString(" app = web , env in ( a , b ) ")).toMatchObject({ selector: "app=web,env in (a,b)" });
    expect(parseSelectorString("app=web,tier in (a b)")).toEqual({ error: "tier in (a b)" });
  });
});

describe("parseSelectorString", () => {
  it("accepts what kubectl -l accepts", () => {
    for (const s of ["app=web", "app==web", "app!=web", "!canary", "canary", "env in (prod,staging)", "env notin (dev)", "example.com/tier=front", "replicas>2", "a=,b=c"]) {
      expect(parseSelectorString(s), s).toHaveProperty("selector");
    }
  });

  it("rejects what the API server would", () => {
    for (const s of ["app=web=x", "env in ()", "env in (a,)", "-bad=x", "app=has space", "a,,b", "x in prod"]) {
      expect(parseSelectorString(s), s).toHaveProperty("error");
    }
  });
});
