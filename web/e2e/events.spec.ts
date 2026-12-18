// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Resources › Events: a click or tap on an event's row opens the event, as
 * Enter does, and the Object cell's link opens the object the event is
 * about. A row opened the object, and the event's page was reachable only
 * from the keyboard and the row's menu; on a phone, not at all.
 *
 * @module e2e/events
 */
import { expect, type Page, test } from "@playwright/test";

import { EVENT_SPECS, eventKey, eventName, eventNamespace } from "../src/lib/demo-data/events";
import { BASE, startInDemoMode } from "./support/demo";

/** notification-svc's back-off warning, by the name the demo gives it. */
const BACKOFF = EVENT_SPECS.find((e) => e.reason === "BackOff" && e.objName.startsWith("notification-svc-"))!;
const NAME = eventName(BACKOFF.objName, eventKey(BACKOFF));
const EVENT = `/resources/events/${eventNamespace(BACKOFF)}/${NAME}`;
const POD = `/resources/pods/${BACKOFF.objNamespace}/${BACKOFF.objName}`;
const OBJECT = `${BACKOFF.objKind}/${BACKOFF.objName}`;

/** The back-off's row: other events are about the same pod. */
const backOffRow = (page: Page) => page.locator("[role=grid] [role=row][data-index]").filter({ hasText: OBJECT }).filter({ hasText: "BackOff" });

test.describe("Events on a phone (390 px)", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a tap on an event's row opens the event's overview", async ({ page }) => {
    await startInDemoMode(page);
    await page.goto(`${BASE}/resources/events`);
    const row = backOffRow(page);
    await expect(row).toContainText("Warning · BackOff · Back-off restarting failed container");
    // Under the object's name, on the reason and message.
    const { x, y, height } = (await row.getByText("Back-off restarting", { exact: false }).boundingBox())!;
    await page.touchscreen.tap(x + 8, y + height / 2);
    await expect(page).toHaveURL((url) => url.pathname === EVENT);
    await expect(page.locator(`h1[title="${NAME}"]`)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Event", exact: true })).toBeVisible();
  });

  test("a tap on its object opens the object", async ({ page }) => {
    await startInDemoMode(page);
    await page.goto(`${BASE}/resources/events`);
    await backOffRow(page).getByRole("link", { name: OBJECT }).tap();
    await expect(page).toHaveURL((url) => url.pathname === POD);
    await expect(page.locator(`h1[title="${BACKOFF.objName}"]`)).toBeVisible();
  });
});

test.describe("Events at 1440 px", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("a click on an event's Object link opens the object", async ({ page }) => {
    await startInDemoMode(page);
    await page.goto(`${BASE}/resources/events`);
    await backOffRow(page).getByRole("link", { name: OBJECT }).click();
    await expect(page).toHaveURL((url) => url.pathname === POD);
    await expect(page.locator(`h1[title="${BACKOFF.objName}"]`)).toBeVisible();
  });

  test("a click elsewhere on the row, its reason too, opens the event beside the list", async ({ page }) => {
    await startInDemoMode(page);
    await page.goto(`${BASE}/resources/events`);
    // The reason links to the event for the keyboard and screen readers; a click on it goes through to the row's link.
    const reason = backOffRow(page).getByRole("link", { name: "BackOff", exact: true });
    expect(new URL((await reason.getAttribute("href"))!, BASE).pathname).toBe(EVENT);
    const { x, y, width, height } = (await reason.boundingBox())!;
    await page.mouse.click(x + width / 2, y + height / 2);
    await expect(page).toHaveURL((url) => url.pathname === "/resources/events" && url.searchParams.get("sel") === `${eventNamespace(BACKOFF)}/${NAME}`);
    await expect(page.getByRole("heading", { name: "Event", exact: true })).toBeVisible();
  });
});
