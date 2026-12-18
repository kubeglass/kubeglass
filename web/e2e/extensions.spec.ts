// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The extensions file in demo mode: Settings › Extensions shows it in an
 * editor that marks a mistake on its line, and the file's actions are in a
 * row's menu.
 *
 * @module e2e/extensions
 */
import { expect, test } from "@playwright/test";

import { BASE, startInDemoMode } from "./support/demo";

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

test.describe("Extensions", () => {
  test.beforeEach(async ({ page }) => {
    await startInDemoMode(page);
  });

  test("Settings › Extensions shows the file in an editor, with what it adds", async ({ page }) => {
    await page.goto(`${BASE}/settings?tab=extensions`, { waitUntil: "networkidle" });
    const toolbar = page.getByRole("toolbar", { name: "Extensions file" });
    await expect(toolbar).toBeVisible();
    await expect(page.locator(".monaco-editor")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator(".monaco-editor .view-lines")).toContainText("Tail logs with stern");
    await expect(toolbar.getByRole("status")).toHaveText("No mistakes");
    await expect(page.getByRole("heading", { name: "What the file adds" })).toBeVisible();
    await expect(page.getByText("Tail logs with stern", { exact: true }).last()).toBeVisible();
  });

  test("a mistake is marked on its line, and the file can't be saved", async ({ page }) => {
    await page.goto(`${BASE}/settings?tab=extensions`, { waitUntil: "networkidle" });
    await expect(page.locator(".monaco-editor")).toBeVisible({ timeout: 20_000 });
    await page.locator(".monaco-editor .view-lines").click();
    // The Desktop Chrome device says Windows, so the editor selects all with Ctrl even on a Mac.
    await page.keyboard.press("Control+A");
    // Pasted, so the editor doesn't indent the lines as it would typed ones.
    await page.evaluate(() => navigator.clipboard.writeText("aliases:\n  dp: deployments\n bad: [\n"));
    await page.keyboard.press("ControlOrMeta+V");

    const toolbar = page.getByRole("toolbar", { name: "Extensions file" });
    await expect(toolbar.getByRole("status")).toHaveText("1 mistake");
    const mistake = page.getByRole("list", { name: "Mistakes in the file" }).getByRole("button", { name: /^Line 3:/ });
    await expect(mistake).toBeVisible();
    await expect(page.locator(".monaco-editor .squiggly-error")).not.toHaveCount(0);
    await expect(toolbar.getByRole("button", { name: "Save" })).toBeDisabled();

    // The mistake goes to its line.
    await mistake.click();
    await expect(page.locator(".monaco-editor .line-numbers.active-line-number")).toHaveText("3");
  });

  test("the file's actions are in a row's menu, with their keys", async ({ page }) => {
    await page.goto(`${BASE}/resources/deployments`, { waitUntil: "networkidle" });
    const row = page.getByRole("row", { name: /api-gateway/ }).first();
    await expect(row).toBeVisible();
    await row.click({ button: "right" });
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Grafana dashboard" })).toBeVisible();
    const stern = menu.getByRole("menuitem", { name: /Tail logs with stern/ });
    await expect(stern).toHaveAttribute("aria-keyshortcuts", "Shift+T");
    // Without --local-shell a dialog shows the command, filled in from the row, to copy.
    await stern.click();
    const dialog = page.getByRole("dialog", { name: /Tail logs with stern/ });
    await expect(dialog.getByText("stern -n production api-gateway --context shopkube-prod-us-east-1")).toBeVisible();
    await dialog.getByRole("button", { name: "Copy" }).click();
    await expect(page.getByText("Copied stern -n production api-gateway --context shopkube-prod-us-east-1")).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("stern -n production api-gateway --context shopkube-prod-us-east-1");
  });
});
