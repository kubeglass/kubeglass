// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { KeepFlags } from "../KeepFlags";

const flags = (text: string) => {
  const { container } = render(<p><KeepFlags text={text} /></p>);
  return { text: container.textContent, kept: [...container.querySelectorAll("span.whitespace-nowrap")].map((s) => s.textContent) };
};

describe("KeepFlags", () => {
  it("keeps each flag of a sentence on one line, so it doesn't break at its hyphens", () => {
    const text = "Where the namespace refuses root, KubeGlass asks for less, as --profile=general, --profile=baseline and then --profile=restricted do.";
    expect(flags(text)).toEqual({ text, kept: ["--profile=general", "--profile=baseline", "--profile=restricted"] });
    expect(flags("as kubectl debug --target adds one.").kept).toEqual(["--target"]);
    expect(flags("KubeGlassは--profile=restrictedと同じものを求めます。").kept).toEqual(["--profile=restricted"]);
  });

  it("leaves words with hyphens inside alone", () => {
    expect(flags("the namespace's pod-security.kubernetes.io/enforce label, non-root").kept).toEqual([]);
  });
});
