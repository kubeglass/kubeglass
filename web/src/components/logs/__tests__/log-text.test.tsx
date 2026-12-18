// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { type AnsiSpan, splitAnsi } from "@/lib/ansi";

import { compileFilter } from "../log-model";
import { styled } from "../log-text";

/** What styled draws, as [text, classes] per piece: "mark" for a match. */
function pieces(text: string, spans: readonly AnsiSpan[], offset: number, query?: string) {
  const { container } = render(<div>{styled(text, spans, offset, query ? compileFilter(query) : undefined)}</div>);
  return [...container.firstChild!.childNodes].map((n) => {
    const el = n as Element;
    if (n.nodeType === Node.TEXT_NODE) return [n.textContent, ""];
    const inner = el.tagName === "MARK" ? el.firstElementChild : null;
    return [n.textContent, [el.tagName === "MARK" ? "mark" : "", el.getAttribute("class") && el.tagName !== "MARK" ? el.getAttribute("class") : "", inner?.getAttribute("class") ?? ""].filter(Boolean).join(" ")];
  });
}

describe("a colored line's text", () => {
  it("draws each span in its color from where the text starts, and a match across spans as marks", () => {
    const { text, spans = [] } = splitAnsi("INFO \x1b[32mok\x1b[39m done \x1b[1;31mfail\x1b[0m");
    expect(text).toBe("INFO ok done fail");
    expect(pieces(text.slice(5), spans, 5, "ok done f")).toEqual([
      ["ok", "mark"],
      [" done ", "mark"],
      ["f", "mark font-semibold"],
      ["ail", "text-ansi-red font-semibold"],
    ]);
  });

  // Looking each piece's span and match up from the start took 16 s for
  // this line; walking them once takes a fraction of the bound, even on a busy machine.
  it("draws a 256 KiB line of 44,000 spans and as many matches in under two seconds", () => {
    const words = Array.from({ length: 44_000 }, (_, i) => `\x1b[${31 + (i % 7)}mword${i % 10}\x1b[39m `);
    const { text, spans = [] } = splitAnsi(words.join(""));
    expect(spans.length).toBeGreaterThanOrEqual(44_000);
    expect(text.length).toBeGreaterThan(256 * 1024);
    const filter = compileFilter("or");
    const began = performance.now();
    const parts = styled(text, spans, 0, filter) as unknown[];
    const took = performance.now() - began;
    expect(parts.length).toBeGreaterThan(100_000);
    expect(took).toBeLessThan(2_000);
  });
});
