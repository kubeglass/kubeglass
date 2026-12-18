// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { formatValue, mergeValues, parseValues, valueChanges, valuesOverrides, valuesYaml } from "../helm-values";

describe("parseValues", () => {
  it("reads empty text and comments as no values", () => {
    expect(parseValues("")).toEqual({ values: {} });
    expect(parseValues("# nothing set\n")).toEqual({ values: {} });
  });

  it("says where the YAML breaks", () => {
    const p = parseValues("a: 1\nb: [1, 2\n");
    expect(p.error).toBeTruthy();
    expect(p.line).toBeGreaterThanOrEqual(2);
  });

  it("refuses values that aren't a mapping", () => {
    expect(parseValues("- a\n- b\n").error).toMatch(/mapping/);
  });
});

describe("valuesOverrides", () => {
  const defaults = { replicaCount: 1, image: { repository: "nginx", tag: "" }, resources: {}, args: ["a"], tls: { enabled: false } };

  it("keeps only what differs from the defaults", () => {
    expect(valuesOverrides(defaults, defaults)).toEqual({});
    expect(valuesOverrides(defaults, { ...defaults, replicaCount: 2, image: { repository: "nginx", tag: "1.27" } }))
      .toEqual({ replicaCount: 2, image: { tag: "1.27" } });
  });

  it("leaves out keys that aren't written, as helm install -f does, and keeps an explicit null", () => {
    expect(valuesOverrides(defaults, { service: { type: "NodePort" } })).toEqual({ service: { type: "NodePort" } });
    expect(valuesOverrides(defaults, { ...defaults, tls: null })).toEqual({ tls: null });
  });

  it("sends a list whole and new keys as they are", () => {
    expect(valuesOverrides(defaults, { ...defaults, args: ["a", "b"], extra: { x: 1 }, resources: { limits: { cpu: "1" } } }))
      .toEqual({ args: ["a", "b"], extra: { x: 1 }, resources: { limits: { cpu: "1" } } });
  });
});

describe("mergeValues", () => {
  it("merges maps, replaces the rest, and removes keys set to null", () => {
    expect(mergeValues({ a: { b: 1, c: 2 }, d: [1], e: true }, { a: { c: 3 }, d: [2], e: null }))
      .toEqual({ a: { b: 1, c: 3 }, d: [2] });
  });
});

describe("valueChanges", () => {
  it("lists changed, added and removed values by path", () => {
    expect(valueChanges(
      { replicaCount: 1, ui: { message: "hi", color: "#fff" }, "server.insecure": false },
      { replicaCount: 2, ui: { message: "hi" }, "server.insecure": false, extra: [1] },
    )).toEqual([
      { path: "replicaCount", kind: "changed", before: 1, after: 2 },
      { path: "ui.color", kind: "removed", before: "#fff" },
      { path: "extra", kind: "added", after: [1] },
    ]);
  });

  it("quotes keys that aren't plain names", () => {
    expect(valueChanges({ configs: { params: { "server.insecure": false } } }, { configs: { params: { "server.insecure": true } } })[0]?.path)
      .toBe('configs.params["server.insecure"]');
  });
});

describe("valuesYaml and formatValue", () => {
  it("writes no YAML for no values", () => {
    expect(valuesYaml({})).toBe("");
    expect(valuesYaml({ a: { b: 1 } })).toBe("a:\n  b: 1\n");
  });

  it("shows a value on one line, cut when long", () => {
    expect(formatValue("text")).toBe('"text"');
    expect(formatValue({ a: 1 })).toBe('{"a":1}');
    expect(formatValue("x".repeat(200), 10)).toHaveLength(10);
  });
});
