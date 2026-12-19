// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { placeholders } from "../../../scripts/i18n.mjs";

// `node scripts/i18n.mjs keys` compares each translation's placeholders with the English.
describe("the i18n key check's placeholders", () => {
  // ja.json's askAgent.needsMcp names the agent twice, as Japanese does; the check called that a problem.
  it("takes a placeholder used twice as the same one", () => {
    expect(placeholders("{{agent}} は MCP サーバーを通じて読むため、{{agent}} に設定しておく必要があります。"))
      .toBe(placeholders("{{agent}} reads the cluster through the kubeglass MCP server, which has to be set up in it."));
  });

  it("tells a translation that drops or renames a placeholder from its English", () => {
    const en = placeholders("{{count}} pods in {{namespace}}");
    expect(placeholders("{{count}} Pods")).not.toBe(en);
    expect(placeholders("{{count}} Pods in {{ns}}")).not.toBe(en);
  });

  it("doesn't mind the order a language puts them in", () => {
    expect(placeholders("{{namespace}} の {{count}} 個の Pod")).toBe(placeholders("{{count}} pods in {{namespace}}"));
  });
});
