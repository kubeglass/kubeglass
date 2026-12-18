// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Command Palette & Global Keyboard Shortcut e2e tests.
 *
 * Validates the command palette opens, accepts input, shows actions,
 * and executes navigation commands.
 *
 * @module e2e/command-palette
 */
import { expect, test } from "@playwright/test";

import { BASE, enterDemoMode, startInDemoMode } from "./support/demo";


/** Activate demo mode so the full UI is available. */

test.describe("Command Palette: Open & Close", () => {
  test.beforeEach(async ({ page }) => {
    await enterDemoMode(page);
  });

  test("opens command palette with Cmd/Ctrl+K", async ({ page }) => {
    // The page is Desktop Chrome's, a Windows browser, whatever the machine: its command key is Ctrl.
    const modifier = "Control";
    await page.keyboard.press(`${modifier}+k`);

    const palette = page.getByRole("dialog", { name: "Command palette" });
    await expect(palette).toBeVisible();
    await expect(palette.getByRole("combobox", { name: "Command palette" })).toBeFocused();
  });

  test("closes command palette with Escape", async ({ page }) => {
    const modifier = "Control";
    await page.keyboard.press(`${modifier}+k`);
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await expect(palette).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(palette).toBeHidden();
  });

  test("Escape leaves a : command first, then closes", async ({ page }) => {
    await page.keyboard.press(":");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    const input = palette.getByRole("combobox");
    await expect(input).toHaveValue(":");
    await input.pressSequentially("dep");
    await expect(input).toHaveValue(":dep");

    await page.keyboard.press("Escape");
    await expect(input).toHaveValue(":");
    await page.keyboard.press("Escape");
    await expect(palette).toBeHidden();
  });
});

test.describe("Command Palette: Search & Navigation", () => {
  test.beforeEach(async ({ page }) => {
    await enterDemoMode(page);
  });

  test("clicking command palette trigger opens search input", async ({ page }) => {
    const trigger = page.locator('[data-tour="command-palette"]');
    await trigger.click();

    // The palette's code loads on first use, so wait for its input rather than a fixed time.
    const input = page.locator("input[type='text'], input[placeholder*='search' i], input[placeholder*='command' i], input[placeholder*='type' i]");
    await expect(input.first()).toBeVisible();
  });

  // The rows below the search box stay put when the typing rests and the
  // search starts, so a click aimed at one doesn't open the row that moved
  // into its place (it opened the Applications map for "dep").
  test("opens the row a click was aimed at while the search was starting", async ({ page }) => {
    await page.keyboard.press("Control+k");
    const input = page.getByRole("combobox", { name: "Command palette" });
    await expect(input).toBeFocused();
    await input.pressSequentially("dep");
    const box = await page.getByRole("option", { name: /^Deployments/ }).first().boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    // Clicked a moment later, the pointer still where it was aimed.
    await page.waitForTimeout(350);
    await page.mouse.down();
    await page.mouse.up();
    await expect(page).toHaveURL(/\/resources\/deployments(\?|$)/);
  });
});

test.describe("Command Palette: keys", () => {
  test.beforeEach(async ({ page }) => {
    // Every namespace, as the demo starts, so "node" finds the pods on the nodes too.
    await startInDemoMode(page);
    await page.goto(BASE);
    await page.locator('[data-tour="command-palette"]').waitFor();
  });

  // Opened with an empty box, the first row was highlighted and the box named none, also after Esc.
  test("names the highlighted first row as the box's active descendant when it opens, and when it opens again", async ({ page }) => {
    const palette = page.getByRole("dialog", { name: "Command palette" });
    const input = palette.getByRole("combobox", { name: "Command palette" });
    const highlighted = palette.locator('[cmdk-item][aria-selected="true"]');
    for (let i = 0; i < 2; i++) {
      await page.keyboard.press("Control+k");
      await expect(input).toBeFocused();
      await expect(highlighted).toHaveCount(1);
      await expect(input).toHaveAttribute("aria-activedescendant", (await highlighted.getAttribute("id"))!);
      await page.keyboard.press("Escape");
      await expect(palette).toBeHidden();
    }
  });

  // Arrowed past the fifth row, the highlighted row was just below the list's edge, the box's
  // aria-activedescendant named the row before it, and after typing it named none.
  test("keeps the row the arrow keys highlight in view, names it as the box's active descendant, and opens it with Enter", async ({ page }) => {
    await page.keyboard.press("Control+k");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    const input = palette.getByRole("combobox", { name: "Command palette" });
    await expect(input).toBeFocused();
    await input.pressSequentially("node");
    // The search has answered: the objects are listed, the best match highlighted and named.
    const highlighted = palette.locator('[cmdk-item][aria-selected="true"]');
    await expect(palette.getByRole("option").nth(8)).toBeVisible();
    await expect(input).toHaveAttribute("aria-activedescendant", (await highlighted.getAttribute("id"))!);
    for (let i = 0; i < 7; i++) await page.keyboard.press("ArrowDown");
    const eighth = palette.getByRole("option").nth(7);
    await expect(eighth).toHaveAttribute("aria-selected", "true");
    await expect(highlighted).toHaveCount(1);
    await expect(eighth).toBeInViewport({ ratio: 1 });
    await expect(input).toHaveAttribute("aria-activedescendant", (await eighth.getAttribute("id"))!);
    const name = (await eighth.locator(".truncate").first().textContent())!.trim();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/${name}(\\?|$)`));
  });
});

test.describe("Command Palette: first open", () => {
  // Keys typed right after the first Ctrl+K, while the palette's code is
  // still loading, go into its box rather than to the page, where n opens
  // the namespace picker.
  test("keeps what is typed right after the first Ctrl+K", async ({ page }) => {
    test.slow();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await startInDemoMode(page);
    await page.goto(BASE);
    // As soon as the top bar shows: the palette's code loads a second after the first page.
    await page.locator('[data-tour="command-palette"]').waitFor();
    await page.keyboard.press("Control+k");
    await page.keyboard.type("nodes");

    const palette = page.getByRole("dialog", { name: "Command palette" });
    await expect(palette.getByRole("option", { name: /^Nodes/ }).first()).toBeVisible();
    await expect(palette.getByRole("combobox", { name: "Command palette" })).toHaveValue("nodes");
    await expect(page.getByRole("textbox", { name: "Search namespaces" })).toHaveCount(0);
  });
});

test.describe("Keyboard Shortcuts", () => {
  test.beforeEach(async ({ page }) => {
    await enterDemoMode(page);
  });

  test("? key opens keyboard shortcuts help", async ({ page }) => {
    await page.keyboard.press("?");
    const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await expect(help).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(help).toBeHidden();
  });
});
