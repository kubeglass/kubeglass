// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Sidebar navigation e2e tests.
 *
 * The sidebar lists every page once in a few groups, marks the current
 * page, collapses to icons, and opens the command palette.
 *
 * @module e2e/sidebar-navigation
 */
import { expect, test } from "@playwright/test";

import { BASE, enterDemoMode } from "./support/demo";

test.describe("Sidebar", () => {
  test.beforeEach(async ({ page }) => {
    await enterDemoMode(page);
    await page.goto(BASE, { waitUntil: "networkidle" });
  });

  test("has a labeled navigation landmark with the pages and the kinds", async ({ page }) => {
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    await expect(nav).toBeVisible();
    await expect(nav.getByText("Resources", { exact: true })).toBeVisible();
    for (const name of ["Overview", "Applications", "Pods", "Deployments", "Timeline", "Monitoring", "Security", "Clusters"]) {
      await expect(nav.getByRole("link", { name: new RegExp(`^${name}`) })).toBeVisible();
    }
    // Categories open and close, and stay that way.
    await nav.getByRole("button", { name: /^Network/ }).click();
    await expect(nav.getByRole("link", { name: /^Services/ })).toBeVisible();
  });

  test("marks the current kind", async ({ page }) => {
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    await nav.getByRole("link", { name: /^Deployments/ }).click();
    await expect(page).toHaveURL(/\/resources\/deployments(\?|$)/);
    await expect(nav.getByRole("link", { name: /^Deployments/ })).toHaveAttribute("aria-current", "page");
  });

  test("a resource's detail page keeps its kind marked, and rows are links", async ({ page }) => {
    await page.goto(`${BASE}/resources/deployments`, { waitUntil: "networkidle" });
    const link = page.locator("main [role=row] a[data-row-link]").first();
    const href = await link.getAttribute("href");
    expect(href).toMatch(/\/resources\/deployments\/.+\/.+/);
    await page.goto(`${BASE}${href}`);
    await expect(page).toHaveURL(/\/resources\/deployments\/.+\/.+/);
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    await expect(nav.getByRole("link", { name: /^Deployments/ })).toHaveAttribute("aria-current", "page");
  });

  test("on a wide screen a row opens beside the list, follows the keys and closes on Escape", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });
    await page.locator("main [role=row] a[data-row-link]").first().click();
    const pane = page.getByRole("complementary").filter({ has: page.getByRole("tablist") });
    await expect(pane).toBeVisible();
    await expect(page).toHaveURL(/[?&]sel=/);
    const first = await pane.getByRole("heading", { level: 1 }).textContent();
    await page.keyboard.press("j");
    await expect(pane.getByRole("heading", { level: 1 })).not.toHaveText(first ?? "");
    await page.keyboard.press("Escape");
    await expect(pane).toBeHidden();
    await expect(page).not.toHaveURL(/[?&]sel=/);
  });

  test("below 1280 pixels a row opens its own page", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto(`${BASE}/resources/deployments`, { waitUntil: "networkidle" });
    await page.locator("main [role=row] a[data-row-link]").first().click();
    await expect(page).toHaveURL(/\/resources\/deployments\/.+\/.+/);
  });

  test("j, k and Enter open a row from the keyboard", async ({ page }) => {
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });
    await page.keyboard.press("j");
    await page.keyboard.press("j");
    const focused = page.locator("main [role=row][data-focused]");
    await expect(focused).toHaveCount(1);
    // A name cut in the middle has a screen-reader copy and two halves; data-full has it once.
    const name = (await focused.locator("a[data-row-link] [data-full]").first().getAttribute("data-full")) ?? "";
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/resources/pods/[^/]+/${name.trim()}`));
  });

  // Esc on an object's page went to its list as a new page: the list came
  // back at its top with no cursor, while Back kept both, and k9s's Esc does.
  test("Esc from an object opened from its list goes back to the list's cursor and scroll", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 600 });
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });
    const focused = page.locator("main [role=row][data-focused]");
    const nameOf = async () => (await focused.locator("a[data-row-link] [data-full]").first().getAttribute("data-full"))?.trim() ?? "";
    // The list's own scroller, or the page's when the list grows with it.
    const scrolled = () => page.locator("main [role=grid]").first().evaluate((grid) => {
      let top = 0;
      for (let el: Element | null = grid; el; el = el.parentElement) top = Math.max(top, el.scrollTop);
      return top;
    });
    await page.keyboard.press("G");
    await page.keyboard.press("k");
    await page.keyboard.press("k");
    await expect(focused).toHaveCount(1);
    const name = await nameOf();
    await expect.poll(scrolled).toBeGreaterThan(0);
    const top = await scrolled();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/resources/pods/[^/]+/${name}`));
    await expect(page.getByRole("heading", { level: 1, name: new RegExp(name) })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL(/\/resources\/pods(\?|$)/);
    await expect(focused).toHaveCount(1);
    await expect.poll(nameOf).toBe(name);
    await expect.poll(scrolled).toBe(top);
    // Back to the list, not to a new copy of it: Forward opens the pod again.
    await page.goForward();
    await expect(page).toHaveURL(new RegExp(`/resources/pods/[^/]+/${name}`));
  });

  test("Esc from an object opened elsewhere opens its list with the cursor on it", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 600 });
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });
    await page.keyboard.press("G");
    const focused = page.locator("main [role=row][data-focused]");
    await expect(focused).toHaveCount(1);
    const href = await focused.locator("a[data-row-link]").first().getAttribute("href");
    const name = (await focused.locator("a[data-row-link] [data-full]").first().getAttribute("data-full"))?.trim() ?? "";
    await page.goto(`${BASE}${href}`, { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { level: 1, name: new RegExp(name) })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL(/\/resources\/pods(\?|$)/);
    await expect(focused).toHaveCount(1);
    await expect.poll(async () => (await focused.locator("a[data-row-link] [data-full]").first().getAttribute("data-full"))?.trim()).toBe(name);
    await expect(focused).toBeInViewport();
  });

  test("collapses to icons and expands again", async ({ page }) => {
    await page.getByRole("button", { name: "Collapse sidebar" }).click();
    await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    await expect(nav.getByRole("link", { name: /Overview/ })).toBeVisible();
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await expect(page.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
  });

  // Below 1280 px, where the top bar shows search as an icon; wider, its search box stands in for this one.
  test("the search button opens the command palette", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.getByRole("button", { name: /Search or jump/i }).click();
    await expect(page.getByRole("combobox")).toBeFocused();
  });

  test("the skip links move focus without adding a history entry", async ({ page }) => {
    const entries = await page.evaluate(() => history.length);
    await page.getByRole("link", { name: "Skip to navigation" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeFocused();
    await page.getByRole("link", { name: "Skip to main content" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("main#main-content")).toBeFocused();
    expect(page.url()).not.toContain("#");
    expect(await page.evaluate(() => history.length)).toBe(entries);
  });

  test("Back returns to where the page was scrolled", async ({ page }) => {
    await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });
    const main = page.locator("main#main-content");
    await main.evaluate((el) => el.scrollTo({ top: 300, behavior: "instant" }));
    await expect.poll(() => main.evaluate((el) => el.scrollTop)).toBe(300);
    // Projects is shorter than the window, so <main> can't stay scrolled there.
    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: /^Projects/ }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.goBack();
    await expect(page).toHaveURL(/\/settings/);
    await expect.poll(() => main.evaluate((el) => el.scrollTop)).toBe(300);
  });
});
