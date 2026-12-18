// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import indexCss from "@/index.css?raw";
import tokensCss from "@/tokens.css?raw";

/*
 * A color class whose name isn't a --color-* token makes no CSS at all:
 * bg-surface-raised left the Overview's namespace buttons without a fill,
 * and text-status-danger an error in the body color. The CSS is imported
 * one file at a time: a ?raw glob of it comes back empty under vitest.
 */
const css = indexCss + tokensCss;
const tokens = new Set([...css.matchAll(/--color-([a-z0-9-]+)\s*:/g)].map((m) => m[1] ?? ""));

const sources = import.meta.glob<string>(["/src/**/*.tsx", "!**/__tests__/**"], { query: "?raw", import: "default", eager: true });

/** A color utility of the app's token families, its opacity left off: bg-surface-inset, hover:border-status-error/30. */
const COLOR_CLASS = /(?<![\w-])(?:bg|text|border|ring|outline|fill|stroke|divide|from|via|to|decoration|placeholder|caret)-((?:surface|content|status|accent|border|chart|log)(?:-[a-z0-9]+)*)(?:\/\d+)?(?![\w-])/g;

describe("color classes", () => {
  it("name a color token, so each makes CSS", () => {
    expect(tokens.size).toBeGreaterThan(40);
    expect(Object.keys(sources).length).toBeGreaterThan(250);
    const unknown = Object.entries(sources).flatMap(([file, text]) =>
      text.split("\n").flatMap((line, i) =>
        [...line.matchAll(COLOR_CLASS)].filter((m) => !tokens.has(m[1] ?? "")).map((m) => `${file}:${i + 1} ${m[0]}`)),
    );
    expect(unknown).toEqual([]);
  });
});
