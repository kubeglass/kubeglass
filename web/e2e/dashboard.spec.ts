// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Overview e2e tests.
 *
 * The overview leads with what needs attention in demo mode, and each
 * entry opens the resource, its logs or its events.
 *
 * @module e2e/dashboard
 */
import { expect, type Page, test } from "@playwright/test";

import { BASE, enterDemoMode } from "./support/demo";

async function openOverview(page: Page) {
  await enterDemoMode(page);
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
}

test.describe("Overview", () => {
  test.beforeEach(async ({ page }) => {
    await openOverview(page);
  });

  test("loads without errors", async ({ page }) => {
    await expect(page.getByText("Something went wrong")).not.toBeVisible({ timeout: 3_000 });
    await expect(page.locator("main h1")).toBeVisible();
  });

  test("shows the cluster's nodes, pods, CPU and memory", async ({ page }) => {
    const facts = page.locator("main section", { has: page.getByRole("heading", { name: "Cluster" }) });
    for (const label of ["Nodes", "Pods", "CPU", "Memory"]) {
      await expect(facts.getByText(label, { exact: true })).toBeVisible();
    }
  });

  test("lists what needs attention, and an entry opens the resource", async ({ page }) => {
    const section = page.locator("section", { has: page.getByRole("heading", { name: /Needs attention/ }) });
    await expect(section).toBeVisible();
    const first = section.getByRole("listitem").first();
    if (!(await first.isVisible().catch(() => false))) {
      await expect(section.getByText("Nothing needs attention")).toBeVisible();
      return;
    }
    const link = first.getByRole("link").first();
    const href = await link.getAttribute("href");
    await link.click();
    await expect(page).toHaveURL(new RegExp(href!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  test("the Logs link opens the logs tab of an affected pod", async ({ page }) => {
    const logs = page.getByRole("link", { name: /^Logs/ }).first();
    if (!(await logs.isVisible().catch(() => false))) return;
    await logs.click();
    await expect(page).toHaveURL(/\/resources\/[a-z]+\/.+\?(.*&)?tab=logs/);
  });

  test("the namespace and context selectors are in the top bar", async ({ page }) => {
    await expect(page.getByRole("button", { name: /Namespace:/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Switch cluster/ })).toBeVisible();
  });
});
