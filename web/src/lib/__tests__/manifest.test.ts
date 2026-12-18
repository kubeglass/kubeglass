// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { manifestMarkers, readManifest } from "../manifest";

const severity = { Error: 8, Warning: 4 };

describe("readManifest", () => {
  // The same documents, lines and List items as the server (internal/api/apply_manifest.go).
  it("splits documents on --- lines, expands Lists and skips empty documents", () => {
    const text = [
      "# leading comment",
      "apiVersion: v1",
      "kind: ConfigMap",
      "metadata: {name: a}",
      "---",
      "# only a comment",
      "--- # with a comment",
      "apiVersion: v1",
      "kind: List",
      "items:",
      "  - {apiVersion: v1, kind: ConfigMap, metadata: {name: b}}",
      "  - {apiVersion: v1, kind: Secret, metadata: {name: c}}",
      "---",
      '{"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "d"}}',
    ].join("\n");
    const objs = readManifest(text);
    expect(objs.map((o) => [o.document, o.item, o.line, (o.object?.metadata as { name?: string })?.name])).toEqual([
      [0, undefined, 2, "a"],
      [1, 0, 8, "b"],
      [1, 1, 8, "c"],
      [2, undefined, 14, "d"],
    ]);
  });

  it("reports a document that doesn't parse on its line, and keeps the others", () => {
    const objs = readManifest("apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\n---\napiVersion: v1\nkind: Service\nspec:\n  ports:\n    - port: 80\n     targetPort: 8080\n");
    expect(objs).toHaveLength(2);
    expect(objs[0]?.object).toBeDefined();
    expect(objs[1]?.error).toMatch(/indentation/);
    expect(objs[1]?.errorLine).toBe(10);
  });

  it("refuses documents that aren't objects", () => {
    expect(readManifest("- a\n- b\n")[0]?.error).toMatch(/not an object/);
    expect(readManifest("kind: List\nitems: [1]\n")[0]?.error).toMatch(/Item 0/);
    expect(readManifest("# nothing\n---\n\n")).toEqual([]);
  });
});

describe("manifestMarkers", () => {
  it("reports the parser's line and column", () => {
    const [marker] = manifestMarkers("apiVersion: v1\nkind: Pod\nmetadata:\n  name: [unclosed\n", severity);
    expect(marker?.severity).toBe(severity.Error);
    expect(marker?.startLineNumber).toBeGreaterThan(3);
  });

  it("warns about objects without apiVersion or kind, on their own document's line", () => {
    expect(manifestMarkers("metadata:\n  name: x\n", severity).map((m) => m.severity)).toEqual([severity.Warning, severity.Warning]);
    expect(manifestMarkers("apiVersion: v1\nkind: Pod\n", severity)).toEqual([]);
    const [missing] = manifestMarkers("apiVersion: v1\nkind: Pod\n---\napiVersion: v1\nmetadata: {name: x}\n", severity);
    expect(missing?.startLineNumber).toBe(4);
  });
});
