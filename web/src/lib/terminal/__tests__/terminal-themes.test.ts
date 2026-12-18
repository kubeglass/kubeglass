// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import {
  builtInThemes,
  darkTheme,
  lightTheme,
  type TerminalTheme,
  } from "../terminal-themes";


/** sRGB relative luminance (WCAG 2.1 definition). */
function luminance(hex: string): number {
  const h = hex.replace("#", "");
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const r = toLinear(parseInt(h.slice(0, 2), 16));
  const g = toLinear(parseInt(h.slice(2, 4), 16));
  const b = toLinear(parseInt(h.slice(4, 6), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two hex colors. */
function contrastRatio(hex1: string, hex2: string): number {
  const l1 = luminance(hex1);
  const l2 = luminance(hex2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/** All 16 ANSI color fields in a TerminalTheme. */
const ANSI_FIELDS: (keyof TerminalTheme)[] = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow",
  "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
];


describe("terminal-themes", () => {
  describe("TerminalTheme completeness", () => {
    const ALL_FIELDS: (keyof TerminalTheme)[] = [
      "background", "foreground", "cursor", "cursorAccent", "selectionBackground",
      ...ANSI_FIELDS,
    ];

    it.each(Object.entries(builtInThemes))("built-in theme '%s' has all required fields", (_id, theme) => {
      for (const field of ALL_FIELDS) {
        expect(theme).toHaveProperty(field);
        expect(typeof (theme as unknown as Record<string, unknown>)[field]).toBe("string");
      }
    });

  });


  describe("lightTheme - WCAG AA contrast", () => {
    const bg = lightTheme.background;

    it("foreground meets AA for normal text (≥ 4.5:1)", () => {
      const ratio = contrastRatio(bg, lightTheme.foreground);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    });

    it.each(
      ANSI_FIELDS
        .filter((f) => f !== "white" && f !== "brightWhite" && f !== "black")
        .map((f) => [f, (lightTheme as unknown as Record<string, string>)[f]!] as const),
    )("ANSI color '%s' (%s) meets AA for normal text (≥ 4.5:1)", (_field, hex) => {
      const ratio = contrastRatio(bg, hex);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    });

    it("cursor is visible against background (≥ 3:1)", () => {
      const ratio = contrastRatio(bg, lightTheme.cursor);
      expect(ratio).toBeGreaterThanOrEqual(3);
    });
  });


  describe("darkTheme - WCAG AA contrast", () => {
    const bg = darkTheme.background;

    it("foreground meets AA for normal text (≥ 4.5:1)", () => {
      const ratio = contrastRatio(bg, darkTheme.foreground);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    });

    it.each(
      ANSI_FIELDS
        .filter((f) => f !== "black" && f !== "brightBlack")
        .map((f) => [f, (darkTheme as unknown as Record<string, string>)[f]!] as const),
    )("ANSI color '%s' (%s) meets AA for normal text (≥ 4.5:1)", (_field, hex) => {
      const ratio = contrastRatio(bg, hex);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    });

    it("cursor is visible against background (≥ 3:1)", () => {
      const ratio = contrastRatio(bg, darkTheme.cursor);
      expect(ratio).toBeGreaterThanOrEqual(3);
    });
  });



  describe("builtInThemes registry", () => {
    it("includes both baseline themes", () => {
      expect(builtInThemes.dark).toBe(darkTheme);
      expect(builtInThemes.light).toBe(lightTheme);
    });

    it("'auto' entry exists as placeholder", () => {
      expect(builtInThemes.auto).toBeDefined();
    });

    it("all theme IDs are lowercase kebab-case", () => {
      for (const id of Object.keys(builtInThemes)) {
        expect(id).toMatch(/^[a-z][a-z0-9-]*$/);
      }
    });

    it("has at least 10 built-in themes", () => {
      expect(Object.keys(builtInThemes).length).toBeGreaterThanOrEqual(10);
    });
  });
});
