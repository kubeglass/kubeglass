// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { splitAnsi } from "../ansi";

describe("splitAnsi", () => {
  it("leaves text without escape codes as it is", () => {
    expect(splitAnsi("plain line")).toEqual({ text: "plain line" });
  });

  it("keeps the colors, bold, italics and underlines, and where each goes", () => {
    expect(splitAnsi("\x1b[32mINFO\x1b[39m \x1b[1mserver\x1b[22m started \x1b[3;4mnow\x1b[0m")).toEqual({
      text: "INFO server started now",
      spans: [
        { start: 0, end: 4, color: "green" },
        { start: 5, end: 11, bold: true },
        { start: 20, end: 23, italic: true, underline: true },
      ],
    });
  });

  it("reads bright colors as the usual ones, and a style that carries on across codes as one run", () => {
    expect(splitAnsi("\x1b[91mfa\x1b[31mil\x1b[0m")).toEqual({ text: "fail", spans: [{ start: 0, end: 4, color: "red" }] });
    expect(splitAnsi("\x1b[1;33mWARN\x1b[m x")).toEqual({ text: "WARN x", spans: [{ start: 0, end: 4, color: "yellow", bold: true }] });
  });

  it("takes the first 16 of 256 colors and leaves the rest, true colors and backgrounds uncolored", () => {
    expect(splitAnsi("\x1b[38;5;4ma\x1b[38;5;208mb\x1b[38;2;255;0;0mc\x1b[0m")).toEqual({ text: "abc", spans: [{ start: 0, end: 1, color: "blue" }] });
    expect(splitAnsi("\x1b[41;37m ERROR \x1b[0m")).toEqual({ text: " ERROR ", spans: [{ start: 0, end: 7, color: "white" }] });
    expect(splitAnsi("\x1b[38:2::1:2:3mx\x1b[0m")).toEqual({ text: "x" });
  });

  it("drops other escape sequences: cursor moves, titles and links, and a code cut off at the end", () => {
    expect(splitAnsi("\x1b[2K\x1b[1Gdone\x1b]0;title\x07 \x1b]8;;https://x.example\x1b\\link\x1b]8;;\x1b\\ \x1b(B.")).toEqual({ text: "done link ." });
    expect(splitAnsi("cut \x1b[3")).toEqual({ text: "cut " });
    expect(splitAnsi("esc\x1b")).toEqual({ text: "esc" });
  });
});
