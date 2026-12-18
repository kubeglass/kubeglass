// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { expect, test } from "@playwright/test";

import { BASE, enterDemoMode } from "./support/demo";

// The demo's current cluster, shopkube-prod-us-east-1, counts as production by its name.
const DEPLOYMENT = `${BASE}/resources/deployments/production/payment-service`;

test.describe("Production and read-only clusters", () => {
  test("deleting on production takes the object's name, and says Argo CD can put it back", async ({ page }) => {
    await enterDemoMode(page);
    await page.goto(DEPLOYMENT, { waitUntil: "networkidle" });

    await expect(page.getByRole("button", { name: /^shopkube-prod-us-east-1, production\. Switch cluster/ })).toBeVisible();
    await page.getByRole("button", { name: "Delete", exact: true }).first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("looks like a production cluster");
    await expect(dialog).toContainText("Argo CD manages this object for application payment-service");
    const remove = dialog.getByRole("button", { name: "Delete", exact: true });
    await expect(remove).toBeDisabled();
    await dialog.getByRole("textbox", { name: /Type payment-service to confirm/ }).fill("payment-service");
    await expect(remove).toBeEnabled();
  });

  test("a cluster marked read-only offers no changes", async ({ page }) => {
    await enterDemoMode(page);
    await page.goto(`${BASE}/clusters`, { waitUntil: "networkidle" });

    // The Clusters page links to the cluster's settings, where the marks are.
    await page.getByRole("table").getByRole("button", { name: /shopkube-prod-us-east-1/ }).first().click();
    await page.getByRole("link", { name: "Settings for shopkube-prod-us-east-1" }).click();
    await page.getByRole("switch", { name: "Read-only" }).click();
    await expect(page.getByRole("link", { name: "Read-only" })).toBeVisible();

    await page.goto(DEPLOYMENT, { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { name: "payment-service" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Scale", exact: true })).toHaveCount(0);
  });
});
