// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A name cut in the middle (a pod's suffix kept in sight) is copied once and
 * whole: not twice, as its screen-reader copy and its two halves, and without
 * a line break between the halves.
 */
import { expect, test } from "@playwright/test";

import { BASE, startInDemoMode } from "./support/demo";

test.beforeEach(async ({ page }) => {
  await startInDemoMode(page);
});

test("copying a pod's name cut in the middle gives the name once", async ({ page }) => {
  await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });
  const cut = page.locator("main [role=row] [data-mt]").first();
  await expect(cut).toBeVisible();
  const full = (await cut.getAttribute("data-full")) ?? "";
  expect(full.length).toBeGreaterThan(16);
  const copied = await cut.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = document.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const data = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return data.getData("text/plain");
  });
  expect(copied).toBe(full);
});
