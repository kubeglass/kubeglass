// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The YAML editor on an object's page has the editing features of a code
 * editor: find and replace, and comment toggling.
 *
 * @module e2e/yaml-editor
 */
import { expect, test } from "@playwright/test";

import { BASE, startInDemoMode } from "./support/demo";

const POD = "/resources/pods/production/api-gateway-7b9f4c6d8-xq2lm";

test.describe("YAML editor", () => {
  test.beforeEach(async ({ page }) => {
    await startInDemoMode(page);
  });

  test("Ctrl+F opens find in the edit view, and finds the text", async ({ page }) => {
    await page.goto(`${BASE}${POD}?tab=yaml&view=edit`, { waitUntil: "networkidle" });
    const editor = page.locator(".monaco-editor").first();
    await expect(editor.locator(".view-lines")).toContainText("apiVersion", { timeout: 20_000 });
    await editor.locator(".view-lines").click();
    // The Desktop Chrome device says Windows, so the editor's keys use Ctrl even on a Mac.
    await page.keyboard.press("Control+F");
    const find = editor.locator(".find-widget");
    await expect(find).toHaveClass(/visible/);
    await page.keyboard.type("containers");
    await expect(find.locator(".matchesCount")).not.toHaveText(/No results/);
    // Replace is there too.
    await find.getByRole("button", { name: /Toggle Replace/ }).click();
    await expect(find.getByRole("textbox", { name: "Replace" })).toBeVisible();
  });

  test("Ctrl+/ comments out the line", async ({ page }) => {
    await page.goto(`${BASE}${POD}?tab=yaml&view=edit`, { waitUntil: "networkidle" });
    const editor = page.locator(".monaco-editor").first();
    await expect(editor.locator(".view-lines")).toContainText("apiVersion", { timeout: 20_000 });
    await editor.locator(".view-line").first().click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Control+/");
    await expect(editor.locator(".view-line").first()).toHaveText(/^#\s/);
  });
});
