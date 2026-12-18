// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { expect, type Page } from "@playwright/test";

export const BASE = process.env.BASE_URL ?? "http://127.0.0.1:4173";

/** Opens the app and switches to the built-in sample data. */
export async function enterDemoMode(page: Page) {
  await page.goto(BASE, { waitUntil: "networkidle" });
  let exploreButton = page.getByRole("button", { name: /explore with sample data/i }).first();

  if (!(await exploreButton.isVisible().catch(() => false))) {
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });
    exploreButton = page.getByRole("button", { name: /explore with sample data/i }).first();
  }

  await expect(exploreButton).toBeVisible();
  await exploreButton.click();
  await expect(page.getByText(/demo mode/i)).toBeVisible();
}

/**
 * Starts every page the test opens in demo mode, without the extra page load
 * of enterDemoMode: it sets the session flag that "Explore with sample data"
 * sets (lib/demoMode.ts reads it at startup). Call before the first goto.
 */
export async function startInDemoMode(page: Page) {
  await page.addInitScript(() => {
    try {
      window.sessionStorage.setItem("kubeglass-demo", "1");
    } catch {
      // Storage disabled: the page opens without sample data and the test fails visibly.
    }
  });
}
