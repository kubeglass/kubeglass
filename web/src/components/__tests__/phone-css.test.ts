// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import baseCss from "@/base.css?raw";

describe("phone styles", () => {
  // word-break: break-all on every pre and code split log lines mid-word ("loo kup").
  it("wraps code and logs between words, breaking a word only when it doesn't fit", () => {
    const phone = baseCss.slice(baseCss.indexOf("Code blocks: horizontal scroll"));
    const rule = phone.slice(0, phone.indexOf("}"));
    expect(rule).toContain("overflow-wrap: anywhere");
    expect(rule).not.toContain("word-break: break-all");
  });
});
