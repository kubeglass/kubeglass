// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Every dialog, menu and popover the keyboard can open gives the focus back
 * to what opened it when Esc closes it (WCAG 2.4.3, focus order): the
 * button, the row or the field the user was on, not the page.
 */
import { expect, type Page, test } from "@playwright/test";

import { BASE, startInDemoMode } from "./support/demo";

const PODS = "/resources/pods";
const DEPLOYMENT = "/resources/deployments/production/api-gateway";
const POD = "/resources/pods/production/api-gateway-7b9f4c6d8-kp7mn";

interface Case {
  name: string;
  path: string;
  /** Puts the keyboard's focus on the opener. */
  focus: (page: Page) => Promise<void>;
  /** Opens it from the keyboard; Enter by default. */
  open?: (page: Page) => Promise<void>;
  /** Esc presses that close it (2 for a popover whose search box keeps the first). */
  escapes?: number;
  /** The window's width, where the opener shows only on a wide page. */
  width?: number;
}

const button = (name: string | RegExp) => async (page: Page) => {
  await page.getByRole("button", { name }).first().focus();
};
/** The first row of the page's list, as Tab reaches it. */
const firstRow = async (page: Page) => {
  await page.locator("[role=grid] [role=row][tabindex='0']").first().focus();
};

const CASES: Case[] = [
  { name: "account menu", path: PODS, focus: button(/^Account menu/) },
  { name: "an object's Extensions menu", path: DEPLOYMENT, focus: button(/^Extensions$/) },
  { name: "Scale", path: DEPLOYMENT, focus: button(/^Scale$/) },
  { name: "Restart", path: DEPLOYMENT, focus: button(/^Restart$/) },
  { name: "Roll back", path: DEPLOYMENT, focus: button(/^Roll back$/) },
  { name: "Delete", path: DEPLOYMENT, focus: button(/^Delete$/) },
  { name: "Evict", path: POD, focus: button(/^Evict$/) },
  { name: "Debug", path: POD, focus: button(/^Debug$/) },
  { name: "the labels editor", path: DEPLOYMENT, focus: button("Edit labels") },
  {
    name: "the kubectl popover, from a command",
    path: DEPLOYMENT,
    // Its button shows where the page is 64rem (1024 px) wide or more. At
    // 1280 px the page is 1024 px only where scrollbars overlay it (macOS);
    // on Linux and Windows its scrollbar leaves 1018.
    width: 1440,
    focus: button(/^kubectl/),
    open: async (page) => {
      await page.keyboard.press("Enter");
      await page.keyboard.press("Tab");
    },
  },
  { name: "the palette, from the search button", path: PODS, focus: button(/^Search resources/) },
  { name: "Columns", path: PODS, focus: button("Columns") },
  { name: "Export", path: PODS, focus: button(/^Export/) },
  {
    // The editor takes the focus once it loads; its Esc moves on to Validate, the next closes the dialog.
    name: "Create",
    path: PODS,
    focus: button(/^Create/),
    open: async (page) => {
      await page.keyboard.press("Enter");
      await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest(".monaco-editor")), { timeout: 15_000 }).toBe(true);
    },
    escapes: 2,
  },
  { name: "the namespace picker", path: PODS, focus: async (page) => { await page.locator("[data-namespace-selector]").focus(); } },
  { name: "the cluster switcher", path: PODS, focus: button(/switch cluster/i) },
  { name: "a row's menu, with Shift+F10", path: PODS, focus: firstRow, open: async (page) => { await page.keyboard.press("Shift+F10"); } },
  {
    name: "a row's ⋯ menu",
    path: PODS,
    focus: async (page) => {
      await firstRow(page);
      // Right through the row's controls (its containers' squares among them) to its last, the menu button.
      for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight");
      await expect(page.locator(":focus")).toHaveAttribute("aria-label", "More actions");
    },
  },
  { name: "the keyboard shortcuts, with ?", path: PODS, focus: firstRow, open: async (page) => { await page.keyboard.press("?"); } },
  // Desktop Chrome is a Windows browser here: Ctrl+` shows and hides the dock.
  { name: "the dock, with Ctrl+`", path: PODS, focus: firstRow, open: async (page) => { await page.keyboard.press("Control+Backquote"); }, escapes: 0 },
];

/** A short description of the focused element, to compare. */
function focused(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return "body";
    return `${el.tagName.toLowerCase()}|${el.getAttribute("role") ?? ""}|${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)}`;
  });
}

test.describe("Focus returns to what opened a dialog or a menu", () => {
  test.beforeEach(async ({ page }) => {
    await startInDemoMode(page);
  });

  for (const c of CASES) {
    test(c.name, async ({ page }) => {
      if (c.width) await page.setViewportSize({ width: c.width, height: 900 });
      await page.goto(`${BASE}${c.path}`, { waitUntil: "networkidle" });
      // A key first, so the focus that follows is the keyboard's.
      await page.keyboard.press("Shift");
      await c.focus(page);
      const opener = await focused(page);
      expect(opener).not.toBe("body");
      await (c.open ?? ((p: Page) => p.keyboard.press("Enter")))(page);
      // The focus went into what opened.
      await expect.poll(() => focused(page)).not.toBe(opener);
      if (c.escapes === 0) await page.keyboard.press("Control+Backquote");
      else for (let i = 0; i < (c.escapes ?? 1); i++) await page.keyboard.press("Escape");
      await expect.poll(() => focused(page)).toBe(opener);
    });
  }

  test("Esc on the empty dock's chooser leaves the focus on the dock's New tab", async ({ page }) => {
    await page.goto(`${BASE}${PODS}`, { waitUntil: "networkidle" });
    await page.keyboard.press("Shift");
    await page.keyboard.press("Control+Backquote");
    await expect.poll(() => focused(page)).toMatch(/^button\|option\|/);
    await page.keyboard.press("Escape");
    await expect.poll(() => focused(page)).toMatch(/^button\|\|New tab/);
  });
});
