// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { toCsv } from "../export";

describe("toCsv", () => {
  it("quotes every cell, so commas, quotes and line breaks survive", () => {
    expect(toCsv(["Name", "Note"], [["web", 'a, "b"\nc']])).toBe('"Name","Note"\n"web","a, ""b""\nc"');
  });

  it("starts a cell a spreadsheet would run as a formula with ', and leaves numbers and a lone - alone", () => {
    const evil = ['=HYPERLINK("https://evil.example","x")', "+cmd|' /C calc'!A0", "-2+3", "@SUM(A1)", "\tx", "\rx"];
    const csv = toCsv(["v"], evil.map((v) => [v]));
    const cells = csv.split(/\n(?=")/).slice(1);
    expect(cells).toEqual(evil.map((v) => `"'${v.replace(/"/g, '""')}"`));
    expect(toCsv(["v"], [["-"], ["-12"], ["+3.5"], ["10"]])).toBe('"v"\n"-"\n"-12"\n"+3.5"\n"10"');
  });
});
