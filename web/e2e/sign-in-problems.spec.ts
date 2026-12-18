// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The sign-in advice that shows over the app when another trip to the
 * sign-in page wouldn't help: the server refused the browser's requests for
 * carrying two session cookies (cookie_conflict), or asked for a sign-in
 * again right after the sign-in page sent the browser back signed in
 * (sign_in_loop). The server's answers are mocked with page.route, shaped as
 * internal/middleware and internal/login send them.
 *
 * @module e2e/sign-in-problems
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

import { BASE } from "./support/demo";

const WCAG_22_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** GET /auth/session for a browser the server says is signed in (internal/login sessionInfo). */
const SIGNED_IN = { mode: "oidc", provider: "Dex", signedIn: true, user: "jane@example.com", browserSignIn: true, csrfToken: "csrf-1" };

/** What the API answers a request with two session cookies (internal/middleware serveSession). */
const COOKIE_CONFLICT = {
  error: "cookie_conflict",
  message: "The browser sent more than one KubeGlass session cookie, so KubeGlass believes none of them. Delete this site's cookies in the browser, then sign in again.",
};

/** What the API answers a request without a sign-in. */
const SIGN_IN_REQUIRED = { error: "sign_in_required", message: "Sign in to continue." };

/** A KubeGlass that answers its health check and the session as signed in, and every API request with apiAnswer. */
async function mockServer(page: Page, apiAnswer: object) {
  await page.route(/\/healthz$/, (route) => route.fulfill({ json: { status: "ok" } }));
  await page.route(/\/auth\/session$/, (route) => route.fulfill({ json: SIGNED_IN }));
  await page.route(/\/api\//, (route) => route.fulfill({ status: 401, json: apiAnswer }));
}

/** The dialog, open over the app. */
async function openDialog(page: Page, path: string) {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.goto(`${BASE}${path}`);
  const dialog = page.getByRole("dialog", { name: "Sign in to KubeGlass" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  return dialog;
}

/** Focus is in the sign-in dialog. By role and name, since the app behind it keeps closed panels, such as the problem inbox, as hidden dialogs. */
const focusInDialog = (page: Page) =>
  page.getByRole("dialog", { name: "Sign in to KubeGlass" }).evaluate((el) => el.contains(document.activeElement));

/** Focus is in the dialog and Tab and Shift+Tab keep it there. */
async function expectFocusKeptIn(page: Page) {
  await expect.poll(() => focusInDialog(page)).toBe(true);
  for (const key of ["Tab", "Tab", "Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab"]) {
    await page.keyboard.press(key);
    expect(await focusInDialog(page), `focus left the dialog after ${key}`).toBe(true);
  }
}

/** The app is still there behind the dialog, inert: a click on its sidebar does nothing. */
async function expectAppInert(page: Page, path: string) {
  const root = page.locator("#root");
  await expect(root).toHaveAttribute("inert", "");
  expect(await root.evaluate((el) => (el as HTMLElement).inert)).toBe(true);
  const link = page.locator('#root nav[aria-label="Main navigation"] a[href="/timeline"]');
  await expect(link).toHaveCount(1);
  const box = await link.boundingBox();
  expect(box, "the sidebar's Timeline link has a place on screen").not.toBeNull();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.waitForTimeout(300);
  expect(new URL(page.url()).pathname).toBe(path);
  await expect(page.getByRole("dialog", { name: "Sign in to KubeGlass" })).toBeVisible();
}

async function expectNoViolations(page: Page, label: string) {
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG_22_AA).exclude("vite-error-overlay").analyze();
  const summary = violations.map((v) => `[${v.impact}] ${v.id}: ${v.help}\n${v.nodes.slice(0, 3).map((n) => `  → ${n.target.join(" > ")}`).join("\n")}`).join("\n\n");
  expect.soft(violations.map((v) => v.id), `${label}\n${summary}`).toEqual([]);
}

/** Scans in light, then again after the OS switches to dark. */
async function expectNoViolationsInBothThemes(page: Page, label: string) {
  await expectNoViolations(page, `${label} (light)`);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await page.waitForTimeout(300);
  await expectNoViolations(page, `${label} (dark)`);
}

test.describe("Sign-in problems", () => {
  test("two session cookies: the advice shows over the app, which stays inert behind it", async ({ page }) => {
    await mockServer(page, COOKIE_CONFLICT);
    const dialog = await openDialog(page, "/resources/pods");
    await expect(dialog.getByRole("heading", { level: 1, name: "Sign in to KubeGlass" })).toBeVisible();
    await expect(dialog.getByRole("alert")).toContainText("more than one sign-in cookie");
    await expect(dialog.getByRole("link", { name: "Sign in with Dex" })).toHaveAttribute("href", "/auth/login?next=%2Fresources%2Fpods");

    await expectFocusKeptIn(page);
    await expectAppInert(page, "/resources/pods");
    await expectNoViolationsInBothThemes(page, "cookie_conflict dialog");
  });

  test("a sign-in that comes straight back: the loop advice shows over the app", async ({ page }) => {
    // The tab went to the sign-in page a moment ago, which sent it back signed in.
    await page.addInitScript(() => {
      try {
        window.sessionStorage.setItem("kubeglass-sign-in-redirect", String(Date.now()));
      } catch {
        // Storage disabled: the page goes to the sign-in page and the test fails visibly.
      }
    });
    await mockServer(page, SIGN_IN_REQUIRED);
    const dialog = await openDialog(page, "/resources/pods");
    await expect(dialog.getByRole("alert")).toContainText("the sign-in page would only send you back here");

    await expectFocusKeptIn(page);
    await expectAppInert(page, "/resources/pods");
    await expectNoViolationsInBothThemes(page, "sign_in_loop dialog");
  });
});
