// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { type Crd, defaultVersion, flattenSchema, type JsonSchema, schemaType, searchSchema, staleStoredVersions, visibleFields } from "../crd";

const schema: JsonSchema = {
  type: "object",
  properties: {
    apiVersion: { type: "string" },
    spec: {
      type: "object",
      required: ["targetRef"],
      properties: {
        targetRef: { type: "object", description: "What it scales.", properties: { kind: { type: "string" }, name: { type: "string", description: "The target's name." } } },
        containers: {
          type: "array",
          description: "Per-container policies.",
          items: { type: "object", properties: { mode: { type: "string", enum: ["Auto", "Off"], default: "Auto" } } },
        },
        limits: { type: "object", additionalProperties: { "x-kubernetes-int-or-string": true, anyOf: [{ type: "integer" }, { type: "string" }] } },
        replicas: { type: "integer", format: "int32", minimum: 0 },
        tags: { type: "array", items: { type: "string" }, "x-kubernetes-list-type": "set" },
      },
    },
  },
};

describe("flattenSchema", () => {
  const fields = flattenSchema(schema);

  it("lists every field, parents first, with kubectl explain's paths and types", () => {
    expect(fields.map((f) => [f.path, f.type, f.depth])).toEqual([
      ["apiVersion", "string", 0],
      ["spec", "object", 0],
      ["spec.targetRef", "object", 1],
      ["spec.targetRef.kind", "string", 2],
      ["spec.targetRef.name", "string", 2],
      ["spec.containers", "[]object", 1],
      ["spec.containers.mode", "string", 2],
      ["spec.limits", "map[string]int-or-string", 1],
      ["spec.replicas", "integer", 1],
      ["spec.tags", "[]string", 1],
    ]);
  });

  it("marks required fields and keeps descriptions, enums, defaults and constraints", () => {
    const by = (p: string) => fields.find((f) => f.path === p)!;
    expect(by("spec.targetRef")).toMatchObject({ required: true, description: "What it scales.", hasChildren: true });
    expect(by("spec.containers")).toMatchObject({ required: false, hasChildren: true });
    expect(by("spec.containers.mode")).toMatchObject({ enum: ["Auto", "Off"], default: "Auto" });
    expect(by("spec.replicas").notes).toEqual(["format: int32", "minimum: 0"]);
    expect(by("spec.tags").notes).toEqual(["list-type: set"]);
    expect(by("spec.limits").hasChildren).toBe(false);
  });

  it("reads no schema as no fields", () => {
    expect(flattenSchema(undefined)).toEqual([]);
    expect(schemaType({ "x-kubernetes-preserve-unknown-fields": true })).toBe("object");
  });
});

describe("searching and showing the tree", () => {
  const fields = flattenSchema(schema);
  const paths = (fs: { path: string }[]) => fs.map((f) => f.path);

  it("shows the top fields, and the children of open ones", () => {
    expect(paths(visibleFields(fields, new Set()))).toEqual(["apiVersion", "spec"]);
    expect(paths(visibleFields(fields, new Set(["spec"])))).toEqual(["apiVersion", "spec", "spec.targetRef", "spec.containers", "spec.limits", "spec.replicas", "spec.tags"]);
  });

  it("finds fields by name, description and enum value, with the fields above them", () => {
    const byName = searchSchema(fields, "NAME");
    expect([...byName.matches]).toEqual(["spec.targetRef.name"]);
    expect(paths(visibleFields(fields, new Set(), byName))).toEqual(["spec", "spec.targetRef", "spec.targetRef.name"]);
    expect([...searchSchema(fields, "per-container").matches]).toEqual(["spec.containers"]);
    expect([...searchSchema(fields, "off").matches]).toEqual(["spec.containers.mode"]);
    expect(searchSchema(fields, "  ").matches.size).toBe(0);
  });

  it("opens a found field's children when asked", () => {
    const found = searchSchema(fields, "per-container");
    expect(paths(visibleFields(fields, new Set(), found))).toEqual(["spec", "spec.containers"]);
    expect(paths(visibleFields(fields, new Set(["spec.containers"]), found))).toEqual(["spec", "spec.containers", "spec.containers.mode"]);
    expect(visibleFields(fields, new Set(), searchSchema(fields, "nothing like it"))).toEqual([]);
  });
});

describe("versions", () => {
  it("reads the storage version first and the stored versions left to migrate", () => {
    const crd: Crd = {
      spec: { versions: [{ name: "v1beta1", served: true }, { name: "v1", served: true, storage: true }] },
      status: { storedVersions: ["v1beta1", "v1"] },
    };
    expect(defaultVersion(crd)).toBe("v1");
    expect(staleStoredVersions(crd)).toEqual(["v1beta1"]);
    expect(defaultVersion({ spec: { versions: [{ name: "v2", served: false }, { name: "v1", served: true }] } })).toBe("v1");
  });
});
