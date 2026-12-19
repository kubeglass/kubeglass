// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Responsive & Mobile Layout e2e tests.
 *
 * Validates the application behaves correctly at mobile and tablet
 * viewport sizes: sidebar collapses, content reflows, touch targets
 * meet WCAG 2.5.8.
 *
 * @module e2e/responsive
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import { BASE, enterDemoMode, startInDemoMode } from "./support/demo";

/** Mobile viewport (iPhone 14 Pro). */
const MOBILE = { width: 393, height: 852 };
/** Tablet viewport (iPad Air). */
const TABLET = { width: 820, height: 1180 };

test.describe("Responsive: Mobile Viewport", () => {
  test.use({ viewport: MOBILE });

  test("dashboard loads at mobile width", async ({ page }) => {
    await enterDemoMode(page);
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });

    const main = page.locator("main");
    await expect(main).toBeVisible();
  });

  test("sidebar is collapsed or hidden on mobile", async ({ page }) => {
    await enterDemoMode(page);

    // Below the md breakpoint the sidebar is an off-canvas drawer.
    // The sidebar itself: on a phone the menu button carries the tour's sidebar step.
    await expect(page.locator("#sidebar-navigation")).not.toBeInViewport();
  });

  test("touch targets meet WCAG 2.5.8: 24 px, or space around them", async ({ page }) => {
    await enterDemoMode(page);
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
    await page.waitForTimeout(500);

    // No blanket 44 px minimum (it broke phone layouts); axe checks the real rule.
    const results = await new AxeBuilder({ page }).withRules(["target-size"]).analyze();
    expect(results.violations.map((v) => v.nodes.map((n) => n.target.join(" ")))).toEqual([]);
  });

  test("a pod's Shell tab keeps its toolbar's last button in view", async ({ page }) => {
    await startInDemoMode(page);
    // A long container name: it is cut short, not the buttons after it.
    await page.goto(`${BASE}/resources/pods/cert-manager/cert-manager-cainjector-8a9b0c1d2-kl678?tab=shell`);
    const toolbar = page.getByRole("toolbar", { name: "Inline terminal toolbar" });
    await expect(toolbar).toBeVisible();
    const last = toolbar.getByRole("button", { name: "Open in the dock" });
    await expect(last).toBeVisible();
    const bar = await toolbar.boundingBox();
    const button = await last.boundingBox();
    expect(bar && button && button.x + button.width <= bar.x + bar.width).toBe(true);
  });

  // On a phone the extensions menu opened 38 px past the left edge, and the ⋮ menu 127 px: their items had no visible names.
  test("an object's menus open with every item on the screen", async ({ page }) => {
    await startInDemoMode(page);
    await page.goto(`${BASE}/resources/deployments/production/api-gateway`, { waitUntil: "networkidle" });
    for (const name of [/^Extensions$/, /^More actions$/]) {
      await page.getByRole("button", { name }).first().click();
      const items = page.getByRole("menu").getByRole("menuitem");
      await expect(items.first()).toBeVisible();
      for (const box of await items.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON() as DOMRect))) {
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(MOBILE.width);
      }
      await page.keyboard.press("Escape");
    }
  });

  test("no horizontal scroll overflow", async ({ page }) => {
    await enterDemoMode(page);
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
    await page.waitForTimeout(500);

    const hasHScroll = await page.evaluate(() => {
      return document.documentElement.scrollWidth > document.documentElement.clientWidth;
    });
    expect(hasHScroll).toBe(false);
  });
});

test.describe("Responsive: Tablet Viewport", () => {
  test.use({ viewport: TABLET });

  test("dashboard loads at tablet width", async ({ page }) => {
    await enterDemoMode(page);
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });

    const main = page.locator("main");
    await expect(main).toBeVisible();
  });

  test("the pods list is usable at tablet size", async ({ page }) => {
    await enterDemoMode(page);
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });

    const main = page.locator("main");
    await expect(main).toBeVisible();

    // No error boundary
    const error = page.getByText("Something went wrong");
    await expect(error).not.toBeVisible({ timeout: 2_000 });
  });

  test("settings page works at tablet width", async ({ page }) => {
    await enterDemoMode(page);
    await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });

    const main = page.locator("main");
    await expect(main).toBeVisible();
  });
});

test.describe("Responsive: Large Desktop", () => {
  test.use({ viewport: { width: 2560, height: 1440 } });

  test("dashboard uses full width at 2560px", async ({ page }) => {
    await enterDemoMode(page);
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
    await page.waitForTimeout(500);

    const main = page.locator("main");
    await expect(main).toBeVisible();

    const box = await main.boundingBox();
    if (box) {
      // Main content should expand to use available space
      expect(box.width).toBeGreaterThan(1000);
    }
  });
});

test.describe("Responsive: a laptop's screen", () => {
  test.use({ viewport: { width: 1280, height: 720 } });

  test("the window doesn't scroll, only the panes in it", async ({ page }) => {
    await startInDemoMode(page);
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
    // Text for screen readers far down the sidebar once made the page 224 px
    // taller than this window, so a wheel over it pushed the top bar out of view.
    expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(0);
  });
});

// Copy for AI and Ask your agent once took all of a pod's name's room at
// 1280 px: the actions went beside it and the name went to nothing.
test.describe("Responsive: an object's header", () => {
  const POD_NAME = "notification-svc-8f7e6d5c4-kl012";
  for (const width of [1024, 1280, 1440, 1920, 2560]) {
    test(`keeps a pod's name and state whole beside or above its actions at ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await startInDemoMode(page);
      await page.goto(`${BASE}/resources/pods/production/${POD_NAME}`, { waitUntil: "networkidle" });
      const name = page.locator(`h1[title="${POD_NAME}"]`);
      await expect(name).toBeVisible();
      const layout = await name.evaluate((h1) => {
        const part = h1.parentElement!;
        const actions = part.nextElementSibling!;
        const p = part.getBoundingClientRect();
        const a = actions.getBoundingClientRect();
        return {
          // Nothing in the name's part runs past its end (the state did, under the actions).
          inside: [...part.children].every((c) => c.getBoundingClientRect().right <= p.right + 0.5),
          // The actions are below the name or after it.
          apart: a.top >= p.bottom - 0.5 || a.left >= p.right - 0.5,
          cut: h1.scrollWidth > h1.clientWidth,
        };
      });
      expect(layout.inside).toBe(true);
      expect(layout.apart).toBe(true);
      // The name fits on its line at each of these widths, so nothing of it is cut.
      expect(layout.cut).toBe(false);
    });
  }
});

// Below 1024 px of page (1280 px on Linux and Windows, whose scrollbar
// takes 6 px of it) an object's kubectl button was hidden: below the name it
// can be anywhere in the line, and its popover, which ended at the button's
// end, ran past the page's left edge.
test.describe("Responsive: an object's kubectl commands", () => {
  const DEPLOYMENT = "/resources/deployments/production/api-gateway";

  for (const width of [393, 820, 1100, 1280, 1440]) {
    test(`opens in view from an object's page at ${width} px, and copies a command`, async ({ page, context }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.setViewportSize({ width, height: 900 });
      await startInDemoMode(page);
      await page.goto(`${BASE}${DEPLOYMENT}`, { waitUntil: "networkidle" });
      const button = page.getByRole("button", { name: /^kubectl/ });
      await button.click();
      const popover = page.getByRole("dialog", { name: "kubectl commands" });
      await expect(popover.getByRole("combobox", { name: "Search commands…" })).toBeFocused();
      const where = await page.evaluate(() => {
        const main = document.querySelector("main")!;
        const el = document.querySelector<HTMLElement>("[role=dialog][aria-label='kubectl commands']")!;
        const opener = el.parentElement!.querySelector("button")!;
        const m = main.getBoundingClientRect();
        const left = m.left + main.clientLeft;
        const right = left + main.clientWidth;
        const r = el.getBoundingClientRect();
        const b = opener.getBoundingClientRect();
        return { left: r.left - left, right: right - r.right, width: r.width, endsWithButton: Math.abs(r.right - b.right) < 1, screen: window.innerWidth - r.right };
      });
      // All of it is on the page, which clips what runs past its sides.
      expect(where.left).toBeGreaterThanOrEqual(0);
      expect(where.right).toBeGreaterThanOrEqual(0);
      expect(where.screen).toBeGreaterThanOrEqual(0);
      expect(where.width).toBeGreaterThan(300);
      // At the end of a wide page's header it ends with its button and is 520 px wide, as it always was.
      if (width >= 1440) expect(where).toMatchObject({ endsWithButton: true, width: 520 });
      await popover.getByRole("option").first().click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("kubectl --context 'shopkube-prod-us-east-1' get deployment 'api-gateway' -n 'production'");
    });
  }

  test("opens inside the pane beside a list", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await startInDemoMode(page);
    await page.goto(`${BASE}/resources/deployments`, { waitUntil: "networkidle" });
    await page.locator("main [role=row] a[data-row-link]").first().click();
    const pane = page.getByRole("complementary").filter({ has: page.getByRole("tablist") });
    await expect(pane).toBeVisible();
    await pane.getByRole("button", { name: /^kubectl/ }).click();
    const popover = pane.getByRole("dialog", { name: "kubectl commands" });
    await expect(popover).toBeVisible();
    const where = await pane.evaluate((el) => {
      const r = el.querySelector("[role=dialog]")!.getBoundingClientRect();
      const left = el.getBoundingClientRect().left + el.clientLeft;
      return { left: r.left - left, right: left + el.clientWidth - r.right };
    });
    // All of it is in what the pane shows, clear of its scrollbar.
    expect(where.left).toBeGreaterThanOrEqual(0);
    expect(where.right).toBeGreaterThanOrEqual(0);
  });
});

// Four fix buttons beside a problem's text left it 190 px of a project's row at 1280 px.
test.describe("Responsive: a problem's row", () => {
  for (const [path, width] of [["/projects/storefront", 1280], ["/", 1440], ["/", 1024]] as const) {
    test(`keeps its text 24rem wide or puts the buttons under it, on ${path} at ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await startInDemoMode(page);
      await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
      const rows = page.getByRole("region", { name: /Needs attention/ }).getByRole("listitem");
      await expect(rows.first()).toBeVisible();
      // The problems' rows: a dot, the text and the buttons (the evidence in the text is a list too).
      const layout = await rows.evaluateAll((items) => items
        .filter((li) => li.children.length === 3 && li.children[0].matches("span[aria-hidden]") && li.children[2].matches("div"))
        .map((li) => {
          const text = li.children[1].getBoundingClientRect();
          const buttons = li.children[2].getBoundingClientRect();
          return { width: text.width, under: buttons.top >= text.bottom - 1, from: buttons.left - text.left };
        }));
      expect(layout.length).toBeGreaterThan(1);
      for (const row of layout) {
        if (row.under) expect(row.from).toBe(0);
        else expect(row.width).toBeGreaterThanOrEqual(384);
      }
      // The row with four fixes is among them, under its text.
      expect(layout.some((row) => row.under)).toBe(true);
    });
  }
});

test.describe("Responsive: a laptop's width", () => {
  test.use({ viewport: { width: 1024, height: 768 } });

  test("the pods list shows a long state whole while Name has room", async ({ page }) => {
    await startInDemoMode(page);
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });
    const state = page.getByRole("row", { name: /notification-svc/ }).locator(".truncate", { hasText: "CrashLoopBackOff" });
    await expect(state).toBeVisible();
    // The cell clips what doesn't fit: the state's end is inside its padding.
    const cut = await state.evaluate((el) => {
      let cell = el.parentElement;
      while (cell && getComputedStyle(cell).overflow === "visible") cell = cell.parentElement;
      if (!cell) return false;
      return el.getBoundingClientRect().right > cell.getBoundingClientRect().right - parseFloat(getComputedStyle(cell).paddingRight);
    });
    expect(cut).toBe(false);
  });

  // The top bar covered a maximized Shell tab's toolbar, so Restore size and the menus took no click.
  test("a maximized Shell tab and the logs' full screen are drawn over the top bar", async ({ page }) => {
    await startInDemoMode(page);
    const hitsItself = (el: Element) => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!top && el.contains(top);
    };
    await page.goto(`${BASE}/resources/pods/cert-manager/cert-manager-cainjector-8a9b0c1d2-kl678?tab=shell`);
    await page.getByRole("toolbar", { name: "Inline terminal toolbar" }).getByRole("button", { name: "Maximize" }).click();
    const restore = page.getByRole("button", { name: "Restore size" });
    await expect(restore).toBeVisible();
    expect(await restore.evaluate(hitsItself)).toBe(true);
    await restore.click();
    await expect(page.getByRole("button", { name: "Maximize" })).toBeVisible();
    await page.goto(`${BASE}/resources/pods/cert-manager/cert-manager-cainjector-8a9b0c1d2-kl678?tab=logs`);
    await page.getByRole("button", { name: /^Full screen/ }).first().click();
    const exit = page.getByRole("button", { name: "Exit full screen" }).first();
    await expect(exit).toBeVisible();
    expect(await exit.evaluate(hitsItself)).toBe(true);
  });

  // Four cards side by side cut KUBEGLASS_ENABLE_NODE_SHELL=true at the card's edge.
  test("the dock's New tab wraps a card's hint inside the card, the node shell's variable too", async ({ page }) => {
    await startInDemoMode(page);
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Open or close the dock" }).click();
    // The demo has node shells, so the hint a server without them shows goes in the Local shell card, which says it is off.
    const hint = page.getByRole("option", { name: /^Local shell/ }).getByText(/^Off\./);
    await expect(hint).toBeVisible();
    const fits = await hint.evaluate((el) => {
      el.textContent = "Turned off on this server. Start KubeGlass with KUBEGLASS_ENABLE_NODE_SHELL=true to allow it.";
      const card = el.closest("[role=option]")?.getBoundingClientRect();
      return !!card && el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= card.right;
    });
    expect(fits).toBe(true);
  });
});
