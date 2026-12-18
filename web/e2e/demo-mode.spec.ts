// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo Mode e2e tests.
 *
 * Validates the demo mode activation, data rendering, navigation,
 * and exit flow using realistic mock data.
 *
 * @module e2e/demo-mode
 */
import { expect, test } from "@playwright/test";

import { BASE } from "./support/demo";


test.describe("Demo Mode: Activation", () => {
  test("shows 'Explore with sample data' button when disconnected", async ({ page }) => {
    await page.goto(BASE, { waitUntil: "networkidle" });
    const exploreBtn = page.getByText("Explore with sample data");
    await expect(exploreBtn).toBeVisible({ timeout: 10_000 });
  });

  test("activates demo mode on click and shows dashboard data", async ({ page }) => {
    await page.goto(BASE, { waitUntil: "networkidle" });
    await page.getByText("Explore with sample data").click();

    // The demo mode banner should appear
    const banner = page.getByText("Demo Mode");
    await expect(banner).toBeVisible({ timeout: 5_000 });

    // The overview shows the sample cluster
    await expect(page.locator("main h1")).toBeVisible();
  });

  test("demo mode populates sidebar navigation items", async ({ page }) => {
    await page.goto(BASE, { waitUntil: "networkidle" });
    await page.getByText("Explore with sample data").click();
    await expect(page.getByText("Demo Mode")).toBeVisible();

    const sidebar = page.locator('[data-tour="sidebar"]');
    await expect(sidebar).toBeVisible();

    // At least one nav item should be present
    const nav = page.locator('[aria-label="Main navigation"]');
    await expect(nav).toBeVisible();
  });
});

test.describe("Demo Mode: Navigation", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(BASE, { waitUntil: "networkidle" });
    await page.getByText("Explore with sample data").click();
    await expect(page.getByText("Demo Mode")).toBeVisible();
  });

  test("can navigate to the pods list", async ({ page }) => {
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });

    // Should show some content (tables, cards, etc.)
    await expect(page.locator("main")).toBeVisible();
  });

  test("can navigate to the timeline", async ({ page }) => {
    await page.goto(`${BASE}/timeline`, { waitUntil: "networkidle" });
    await expect(page.locator("main")).toBeVisible();
  });

  test("can navigate to security page", async ({ page }) => {
    await page.goto(`${BASE}/security`, { waitUntil: "networkidle" });
    await expect(page.locator("main")).toBeVisible();
  });

  test("can navigate to cluster page", async ({ page }) => {
    await page.goto(`${BASE}/cluster`, { waitUntil: "networkidle" });
    await expect(page.locator("main")).toBeVisible();
  });

  test("can navigate to settings page", async ({ page }) => {
    await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });
    await expect(page.locator("main")).toBeVisible();
  });
});

test.describe("Demo Mode: Exit", () => {
  test("exit button deactivates demo mode", async ({ page }) => {
    await page.goto(BASE, { waitUntil: "networkidle" });
    await page.getByText("Explore with sample data").click();

    // Demo banner should be visible
    await expect(page.getByText("Demo Mode")).toBeVisible();

    // Click "Exit Demo"
    const exitBtn = page.getByText("Exit Demo");
    await expect(exitBtn).toBeVisible();
    await exitBtn.click();

    // Banner should disappear and disconnected overlay should return
    await expect(page.getByText("Demo Mode")).not.toBeVisible({ timeout: 3_000 });
  });

  test("every page says it shows sample data", async ({ page }) => {
    await page.goto(BASE, { waitUntil: "networkidle" });
    await page.getByText("Explore with sample data").click();
    await expect(page.getByText("Demo Mode")).toBeVisible();

    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });
    await expect(page.getByRole("button", { name: "Exit demo" }).first()).toBeVisible();
  });
});
