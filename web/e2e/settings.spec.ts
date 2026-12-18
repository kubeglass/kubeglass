// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Settings Page e2e tests.
 *
 * Checks that the settings page loads, its section links and filter, the
 * density setting and that it persists, and the jump to a section.
 *
 * @module e2e/settings
 */
import { expect, test } from "@playwright/test";

import { BASE, enterDemoMode, startInDemoMode } from "./support/demo";


test.describe("Settings: Page Load", () => {
  test.beforeEach(async ({ page }) => {
    await enterDemoMode(page);
  });

  test("settings page loads without errors", async ({ page }) => {
    await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });

    const error = page.getByText("Something went wrong");
    await expect(error).not.toBeVisible({ timeout: 3_000 });
  });

  test("settings page has main content area", async ({ page }) => {
    await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });

    const main = page.locator("main");
    await expect(main).toBeVisible();
  });
});

test.describe("Settings: One page", () => {
  test.beforeEach(async ({ page }) => {
    await enterDemoMode(page);
  });

  test("an old tab link opens the page at that section", async ({ page }) => {
    await page.goto(`${BASE}/settings?tab=integrations`, { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { name: "Server" })).toBeInViewport();
  });

  test("the filter keeps the matching settings and says when none match", async ({ page }) => {
    await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });
    const filter = page.getByRole("searchbox", { name: "Search settings" });
    await filter.fill("contrast");
    await expect(page.getByRole("switch", { name: "Higher contrast" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Appearance" })).toBeHidden();
    await filter.fill("no such setting");
    await expect(page.getByText("No matching settings")).toBeVisible();
  });

  test("density changes the list rows", async ({ page }) => {
    await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });
    await page.getByRole("group", { name: "Display density" }).getByRole("button", { name: "Comfortable" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-density", "comfortable");
  });
});

// The sidebar's "opens in a new tab" text sat below the window, so the
// shell could scroll: a jump to a section moved the whole app up 78 px and
// the top bar stayed off screen until a reload. And the jump landed short
// of About when the extensions editor above it grew as it came near.
test.describe("Settings: Jump to a section", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("leaves the top bar in place when the sidebar is taller than the window", async ({ page }) => {
    await startInDemoMode(page);
    await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });
    // The demo's extension links are what make the sidebar taller than the window.
    const nav = page.locator("#sidebar-navigation");
    await expect(nav.locator("[data-extension-links] a").first()).toBeAttached();
    expect(await nav.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);

    await page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "About", exact: true }).click();
    // About's heading at the top of the page's scroller, or as near it as the
    // page's end lets the last section come; it stays there while the
    // extensions editor above it loads and grows.
    const landed = () => page.evaluate(() => {
      const main = document.querySelector("main")!;
      const heading = [...main.querySelectorAll("h2")].find((h) => h.textContent?.trim() === "About")!;
      const top = heading.getBoundingClientRect().top - main.getBoundingClientRect().top;
      const atEnd = main.scrollTop >= main.scrollHeight - main.clientHeight - 1;
      return top >= 0 && top < main.clientHeight && (top <= 32 || atEnd);
    });
    await expect.poll(landed, { timeout: 5_000 }).toBe(true);
    await page.waitForTimeout(1_000);
    expect(await landed()).toBe(true);
    const at = await page.evaluate(() => ({
      header: Math.round(document.querySelector("header")!.getBoundingClientRect().top),
      shell: document.querySelector("header")!.closest(".h-dvh")!.scrollTop,
    }));
    expect(at).toEqual({ header: 0, shell: 0 });
  });
});

// The listener was added after the page had loaded, so the test heard
// none of the errors it was for. The app opens in demo mode, without the
// start page, whose requests get the dev server's 502 with no backend.
test.describe("Settings: Console", () => {
  test("page renders without console errors", async ({ page }) => {
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    await startInDemoMode(page);
    await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { name: "Appearance" })).toBeVisible();

    // Filter out known benign errors (network requests to non-existent backend)
    const criticalErrors = errors.filter(
      (e) => !e.includes("net::ERR") && !e.includes("Failed to fetch") && !e.includes("TypeError: Failed to fetch"),
    );
    expect(criticalErrors).toHaveLength(0);
  });
});

// It went to Settings and back and checked only that the page drew.
test.describe("Settings: Cross-Page State", () => {
  test("settings persist across page navigation", async ({ page }) => {
    await enterDemoMode(page);
    const html = page.locator("html");

    await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });
    await page.getByRole("group", { name: "Display density" }).getByRole("button", { name: "Comfortable" }).click();
    await expect(html).toHaveAttribute("data-density", "comfortable");

    // Each goto loads the app again, so the setting comes from storage.
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
    await expect(html).toHaveAttribute("data-density", "comfortable");
    await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });
    await expect(html).toHaveAttribute("data-density", "comfortable");
  });
});
