// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { expect, test } from "@playwright/test";

import { BASE, enterDemoMode } from "./support/demo";



test.describe("Recovery flows", () => {
  test("without a server, a first-run screen says so and offers the ways in, without the app around it", async ({ page }) => {
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });

    await expect(page.getByRole("heading", { level: 1, name: /can't reach its server/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /explore with sample data/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /try again/i })).toBeVisible();
    // Clusters › Add cluster needs the server; with none, it would only fail.
    await expect(page.getByRole("link", { name: /more ways to connect/i })).toHaveCount(0);
    await expect(page.getByRole("navigation", { name: "Main navigation" })).toHaveCount(0);
  });

  test("sample-data entry from disconnected recovery opens the live app shell", async ({ page }) => {
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });

    await page.getByRole("button", { name: /explore with sample data/i }).click();

    await expect(page.getByText(/demo mode/i)).toBeVisible();
    await expect(page.locator("main")).toBeVisible();
    await expect(page.locator('[aria-label="Main navigation"]')).toBeVisible();
  });

  test("the sidebar groups pages and opens them", async ({ page }) => {
    await enterDemoMode(page);
    await page.goto(BASE, { waitUntil: "networkidle" });

    const navigation = page.getByRole("navigation", { name: "Main navigation" });
    await expect(navigation).toBeVisible();
    await expect(navigation.getByText("Resources", { exact: true })).toBeVisible();

    await navigation.getByRole("link", { name: /^Pods/ }).click();
    await expect(page).toHaveURL(/\/resources\/pods/);

    await navigation.getByRole("link", { name: /^Timeline/ }).click();
    await expect(page).toHaveURL(/\/timeline/);
  });
});
