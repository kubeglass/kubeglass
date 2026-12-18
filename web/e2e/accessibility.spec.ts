// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Accessibility e2e tests: axe-core via Playwright.
 *
 * Every page, and the menus, pickers and dialogs people open on them, is
 * scanned for WCAG 2.2 AA in the light and the dark theme, with sample data.
 * Each test loads its page once: it scans in light, switches the OS color
 * scheme to dark (the app follows it) and scans again. The keyboard tests
 * cover the WCAG 2.2 criteria axe can't check: focus visible (2.4.7), focus
 * not obscured (2.4.11) and reflow at 200% zoom (1.4.10).
 *
 * @see https://github.com/dequelabs/axe-core
 * @module e2e/accessibility
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

import { demoCronJobName } from "../src/lib/demo-data/cron";
import { EVENT_SPECS, eventKey, eventName, eventNamespace } from "../src/lib/demo-data/events";
import { BASE, enterDemoMode, startInDemoMode } from "./support/demo";

/** WCAG 2.0, 2.1 and 2.2 at levels A and AA. */
const WCAG_22_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** Tags that map to WCAG 2.2 Level AAA conformance (superset of AA). */
const WCAG_AAA_TAGS = ["wcag2a", "wcag2aa", "wcag2aaa", "wcag22aa", "best-practice"];

/** The kinds every cluster has (kinds/builtin.ts), and the demo's add-on kinds, in sidebar order. */
const KINDS = [
  "pods", "deployments", "statefulsets", "daemonsets", "replicasets", "jobs", "cronjobs", "horizontalpodautoscalers", "verticalpodautoscalers",
  "services", "ingresses", "ingressclasses", "networkpolicies", "endpointslices",
  "persistentvolumeclaims", "persistentvolumes", "storageclasses", "csidrivers",
  "configmaps", "secrets", "resourcequotas", "limitranges", "poddisruptionbudgets", "priorityclasses", "runtimeclasses",
  "serviceaccounts", "roles", "rolebindings", "clusterroles", "clusterrolebindings",
  "nodes", "namespaces", "events", "leases", "mutatingwebhookconfigurations", "validatingwebhookconfigurations", "apiservices", "customresourcedefinitions",
];

const POD = "/resources/pods/production/api-gateway-7b9f4c6d8-xq2lm";
const DEPLOYMENT = "/resources/deployments/production/api-gateway";
const NODE = "/resources/nodes/node-1.us-east-1a";

/** What a route needs on screen before it's scanned, beyond the page settling. */
const MONACO = ".monaco-editor .view-lines";
const LOG_LINES = "[role=log] [data-index]";

/** The last part of a page's path: the name of its object or application. */
const nameIn = (path: string) => decodeURIComponent(path.split("?")[0].split("/").pop()!);

/**
 * An object's page, scanned once its heading shows the object's name, so a
 * page that failed to load or says the object doesn't exist fails the test
 * instead of passing the scan. That page's heading is an h1 that names the
 * object too, but only the object's own heading has the name as its title.
 */
const objectPage = (path: string, ...ready: string[]) => ({ path, ready: [`h1[title="${nameIn(path)}"]`, ...ready] });

/** An application's page, likewise. Its Not found heading names the application too, so the whole heading has to match. */
const appPage = (path: string, ...ready: string[]) => ({ path, ready: [`h1:text-is("${nameIn(path)}")`, ...ready] });

/** notification-svc's back-off warning, by the name the demo gives it. */
const BACKOFF = EVENT_SPECS.find((e) => e.reason === "BackOff" && e.objName.startsWith("notification-svc-"))!;
const EVENT = `/resources/events/${eventNamespace(BACKOFF)}/${eventName(BACKOFF.objName, eventKey(BACKOFF))}`;

/** A page to scan, and what it needs on screen first (load's ready). */
type Route = { path: string; ready?: string[] };

const ROUTES: Route[] = [
  { path: "/" },
  { path: "/resources" },
  ...KINDS.map((kind) => ({ path: `/resources/${kind}` })),
  { path: "/resources/pods?q=crash" },

  // One object of each kind the sample data has, and every detail tab.
  objectPage(POD),
  objectPage(`${POD}?tab=logs`, LOG_LINES),
  objectPage(`${POD}?tab=shell`),
  objectPage(`${POD}?tab=shell&view=files`),
  objectPage(`${POD}?tab=yaml`, MONACO),
  objectPage(`${POD}?tab=yaml&view=describe`),
  objectPage(`${POD}?tab=events`),
  objectPage("/resources/pods/production/notification-svc-8f7e6d5c4-kl012"),
  objectPage(DEPLOYMENT),
  objectPage(`${DEPLOYMENT}?tab=logs`, LOG_LINES),
  objectPage(`${DEPLOYMENT}?tab=yaml`, MONACO),
  objectPage(`${DEPLOYMENT}?tab=events`),
  objectPage(`${DEPLOYMENT}?tab=history`),
  objectPage(NODE),
  objectPage(`${NODE}?tab=allocation`),
  objectPage("/resources/statefulsets/monitoring/alertmanager"),
  objectPage("/resources/daemonsets/kube-system/fluent-bit"),
  objectPage("/resources/replicasets/production/api-gateway-4c7b6a8f0"),
  // The weekly report's running Job, named for its last scheduled time.
  objectPage(`/resources/jobs/staging/${demoCronJobName("weekly-report", Date.now())}`),
  objectPage("/resources/cronjobs/production/daily-backup"),
  objectPage("/resources/horizontalpodautoscalers/production/api-gateway"),
  objectPage("/resources/verticalpodautoscalers/production/api-gateway"),
  objectPage("/resources/services/monitoring/alertmanager"),
  objectPage("/resources/ingresses/production/api-gateway-ingress"),
  objectPage("/resources/ingressclasses/nginx"),
  objectPage("/resources/networkpolicies/production/allow-api-gateway"),
  objectPage("/resources/persistentvolumeclaims/monitoring/grafana-storage"),
  objectPage("/resources/persistentvolumes/pv-available-01"),
  objectPage("/resources/storageclasses/gp2"),
  objectPage("/resources/configmaps/production/api-gateway-config"),
  objectPage("/resources/secrets/production/api-gateway-tls"),
  objectPage("/resources/resourcequotas/production/production-quota"),
  objectPage("/resources/limitranges/production/default-limits"),
  objectPage("/resources/poddisruptionbudgets/production/api-gateway-pdb"),
  objectPage("/resources/serviceaccounts/production/ci-bot"),
  objectPage("/resources/roles/staging/configmap-editor"),
  objectPage("/resources/rolebindings/production/ci-deployment-manager"),
  objectPage("/resources/clusterroles/admin"),
  objectPage("/resources/clusterrolebindings/cluster-admin-binding"),
  objectPage("/resources/namespaces/argocd"),
  objectPage(EVENT),
  objectPage("/resources/customresourcedefinitions/verticalpodautoscalers.autoscaling.k8s.io"),

  // The hub pages and every tab (lib/navigation.ts, pages/hubs).
  { path: "/apps" },
  { path: "/apps?tab=helm" },
  { path: "/apps?tab=catalog" },
  { path: "/apps?tab=gitops" },
  { path: "/apps?tab=rollouts" },
  { path: "/apps?tab=map", ready: ["[data-map-node]"] },
  { path: "/apps?tab=map&mode=list", ready: ["[role=treeitem]"] },
  appPage("/apps/production/notification-svc?source=argocd&tab=map", "[data-map-node]"),
  appPage("/apps/production/notification-svc?source=argocd"),
  appPage("/apps/ingress-nginx/ingress-nginx?source=helm", LOG_LINES),
  { path: "/timeline" },
  { path: "/timeline?tab=audit" },
  { path: "/monitoring" },
  { path: "/monitoring?tab=restarts" },
  { path: "/monitoring?tab=alerts" },
  { path: "/monitoring?tab=rightsizing" },
  { path: "/monitoring?tab=query" },
  { path: "/security" },
  { path: "/security?tab=access" },
  { path: "/security?tab=certificates" },
  { path: "/security?tab=vulnerabilities" },
  { path: "/security?tab=images" },
  { path: "/security?tab=policies" },
  { path: "/clusters" },
  { path: "/clusters?tab=compare" },
  { path: "/clusters?tab=drift" },
  { path: "/clusters?tab=upgrade" },
  { path: "/clusters?tab=add" },
  { path: "/compare" },
  { path: "/settings" },
  { path: "/no-such-page" },
];

/** Opens the first row's action menu in a list. */
async function openRowMenu(page: Page) {
  const row = page.locator('[role=row][data-index="0"]');
  await row.hover();
  await row.getByRole("button", { name: "More actions" }).click();
  await expect(page.getByRole("menu")).toBeVisible();
}

/**
 * Menus, pickers and dialogs, each opened on a freshly loaded page. scope
 * limits the scan to the overlay when the page under it is scanned on its
 * own in "every page" (the pods list took axe 20 s under load).
 */
const OPEN_STATES: { name: string; path: string; scope?: string; open: (page: Page) => Promise<void> }[] = [
  {
    name: "command palette with results",
    path: "/resources/pods",
    scope: '[role="dialog"][aria-label="Command palette"]',
    open: async (page) => {
      await page.locator('[data-tour="command-palette"]').first().click();
      await page.keyboard.type("api");
      await expect(page.getByRole("option").first()).toBeVisible();
    },
  },
  {
    name: "namespace picker",
    path: "/resources/pods",
    open: async (page) => {
      await page.locator("[data-namespace-selector]").click();
      await expect(page.getByRole("textbox", { name: /search namespaces/i })).toBeVisible();
    },
  },
  {
    name: "cluster picker",
    path: "/resources/pods",
    open: async (page) => {
      await page.getByRole("button", { name: /switch cluster/i }).first().click();
      await expect(page.getByRole("dialog")).toBeVisible();
    },
  },
  { name: "row action menu", path: "/resources/pods", open: openRowMenu },
  {
    name: "delete confirmation",
    path: "/resources/deployments",
    open: async (page) => {
      await openRowMenu(page);
      await page.getByRole("menuitem", { name: "Delete" }).click();
      await expect(page.getByRole("dialog").or(page.getByRole("alertdialog")).first()).toBeVisible();
    },
  },
  {
    name: "expanded Checks rule",
    path: "/security",
    open: async (page) => {
      const id = await page.locator("li[data-rule]:has(button[aria-expanded=false])").first().getAttribute("data-rule");
      const rule = page.locator(`li[data-rule="${id}"] button[aria-expanded]`);
      await rule.click();
      await expect(rule).toHaveAttribute("aria-expanded", "true");
    },
  },
  {
    name: "keyboard shortcuts dialog",
    path: "/resources/pods",
    open: async (page) => {
      await page.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
      await expect(page.getByRole("dialog", { name: /keyboard shortcuts/i })).toBeVisible();
    },
  },
  {
    name: "detail tabs moved by keyboard",
    path: POD,
    open: async (page) => {
      await page.getByRole("tab", { selected: true }).focus();
      await page.keyboard.press("ArrowRight");
      await expect(page.getByRole("tab", { name: "Logs" })).toBeFocused();
    },
  },
  {
    name: "notifications panel",
    path: "/",
    open: async (page) => {
      await page.getByRole("button", { name: /^notifications/i }).first().click();
      await expect(page.getByRole("dialog", { name: "Needs attention" })).toBeVisible();
    },
  },
  {
    name: "user menu",
    path: "/",
    open: async (page) => {
      await page.getByRole("button", { name: /account menu/i }).click();
      await expect(page.getByRole("menu")).toBeVisible();
    },
  },
  {
    name: "YAML from a row's menu",
    path: "/resources/pods",
    open: async (page) => {
      await openRowMenu(page);
      await page.getByRole("menuitem", { name: "View YAML" }).click();
      await expect(page.locator(MONACO).first()).toBeVisible();
    },
  },
  {
    name: "scale dialog",
    path: DEPLOYMENT,
    open: async (page) => {
      await page.getByRole("button", { name: "Scale", exact: true }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
    },
  },
  {
    name: "dock More menu",
    path: "/resources/pods",
    open: async (page) => {
      await openDock(page);
      await page.getByRole("button", { name: "More terminal actions" }).click();
      await expect(page.getByRole("group", { name: "Dock height" })).toBeVisible();
    },
  },
  {
    name: "dock with a session",
    path: "/resources/pods",
    open: async (page) => {
      // The palette's "Open a terminal" starts a session directly, demo mode included.
      // Desktop Chrome is a Windows browser, whose command key is Ctrl on any machine.
      await page.keyboard.press("Control+k");
      await page.keyboard.type("Open a terminal");
      await page.getByRole("option", { name: /Open a terminal/ }).first().click();
      await expect(page.locator('[data-tour="terminal"] [role="tab"]').first()).toBeVisible();
      await expect(page.locator('[data-tour="terminal"] .xterm').first()).toBeVisible();
    },
  },
  {
    name: "More menu on a pod's Shell tab, with its height choices",
    path: `${POD}?tab=shell`,
    open: async (page) => {
      await page.getByRole("button", { name: "More terminal actions" }).click();
      await expect(page.getByRole("group", { name: "Terminal height" }).getByRole("menuitemradio", { name: "Medium" })).toHaveAttribute("aria-checked", "true");
    },
  },
];

/**
 * Opens the dock from the top bar. An empty dock offers its tab types in
 * place, not as a dialog, and leaves the focus where it was.
 */
async function openDock(page: Page) {
  await page.getByRole("button", { name: "Open or close the dock" }).click();
  await expect(page.locator('[data-tour="terminal"]')).toBeVisible();
  await expect(page.getByRole("group", { name: "New tab" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "New tab" })).toHaveCount(0);
}

/** Waits for lazy pages and late data to land. */
async function settle(page: Page, ready: readonly string[] = []) {
  await page.waitForLoadState("networkidle");
  for (const selector of ready) await expect(page.locator(selector).first()).toBeVisible();
  await page.waitForTimeout(300);
}

/**
 * Loads path in the light theme. Transitions and animations are switched off
 * so axe reads the colors a page settles on, not ones halfway through a fade.
 */
async function load(page: Page, path: string, ready?: readonly string[]) {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
  await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" });
  await settle(page, ready);
}

async function expectNoViolations(page: Page, label: string, scope?: string) {
  const axe = new AxeBuilder({ page }).withTags(WCAG_22_AA).exclude("vite-error-overlay");
  const { violations } = await (scope ? axe.include(scope) : axe).analyze();
  expect.soft(violations.map((v) => v.id), `${label}\n${prettyViolations(violations)}`).toEqual([]);
}

/** Scans the page (or only scope in it) as it is in light, then again after the OS switches to dark. */
async function expectNoViolationsInBothThemes(page: Page, label: string, ready?: readonly string[], scope?: string) {
  await expectNoViolations(page, `${label} (light)`, scope);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await settle(page, ready);
  await expectNoViolations(page, `${label} (dark)`, scope);
}

/**
 * axe's best practices for a page's outline, which the WCAG tags leave out:
 * one h1, headings that go down a level at a time (a skipped level reads to
 * a screen reader as a missing section), and table headers with a name.
 */
const OUTLINE_RULES = ["page-has-heading-one", "heading-order", "empty-table-header"];

test.describe("Accessibility: WCAG 2.2 AA on every page", () => {
  test.beforeEach(async ({ page }) => {
    await startInDemoMode(page);
  });

  for (const route of ROUTES) {
    test(route.path, async ({ page }) => {
      await load(page, route.path, route.ready);
      const outline = await new AxeBuilder({ page }).withRules(OUTLINE_RULES).exclude("vite-error-overlay").analyze();
      expect.soft(outline.violations.map((v) => v.id), `${route.path} (outline)\n${prettyViolations(outline.violations)}`).toEqual([]);
      await expectNoViolationsInBothThemes(page, route.path, route.ready);
    });
  }
});

test.describe("Accessibility: WCAG 2.2 AA with menus and dialogs open", () => {
  test.beforeEach(async ({ page }) => {
    await startInDemoMode(page);
  });

  for (const state of OPEN_STATES) {
    test(state.name, async ({ page }) => {
      await load(page, state.path);
      await state.open(page);
      await page.waitForTimeout(200);
      await expectNoViolationsInBothThemes(page, state.name, undefined, state.scope);
    });
  }
});

/**
 * Pages whose parts change at a phone's width: tables that scroll sideways
 * (a keyboard must reach them), and links in a pod's cards (24 px targets).
 * The scans above run at the default width only.
 */
const PHONE_ROUTES: Route[] = [
  objectPage(POD),
  objectPage("/resources/pods/production/notification-svc-8f7e6d5c4-kl012"),
  objectPage(`${NODE}?tab=allocation`),
  { path: "/clusters?tab=upgrade" },
  { path: "/resources/pods" },
];

test.describe("Accessibility: WCAG 2.2 AA at a phone's width", () => {
  test.beforeEach(async ({ page }) => {
    await startInDemoMode(page);
    await page.setViewportSize({ width: 390, height: 844 });
  });

  for (const route of PHONE_ROUTES) {
    test(route.path, async ({ page }) => {
      await load(page, route.path, route.ready);
      await expectNoViolationsInBothThemes(page, `${route.path} at 390 px`, route.ready);
    });
  }
});

/**
 * The page's landmarks (axe's best practices, which the WCAG scans leave
 * out): <main> sat in a region for a production cluster, the demo banner in
 * none, and a phone had a skip link to a sidebar that isn't there.
 */
const LANDMARK_RULES = ["landmark-main-is-top-level", "landmark-one-main", "landmark-no-duplicate-main", "landmark-unique", "region", "skip-link"];

test.describe("Accessibility: landmarks", () => {
  for (const [label, width] of [["wide", 1440], ["phone", 390]] as const) {
    test(`everything on a page is in one landmark, each named once (${label})`, async ({ page }) => {
      await startInDemoMode(page);
      await page.setViewportSize({ width, height: 900 });
      const routes: Route[] = [{ path: "/" }, { path: "/resources/pods" }, objectPage(POD), objectPage(`${POD}?tab=shell&view=files`)];
      for (const route of routes) {
        await load(page, route.path, route.ready);
        const { violations } = await new AxeBuilder({ page }).withRules(LANDMARK_RULES).exclude("vite-error-overlay").analyze();
        expect.soft(violations.map((v) => v.id), `${route.path} at ${width} px\n${prettyViolations(violations)}`).toEqual([]);
      }
    });
  }
});

// ─── Keyboard: the WCAG 2.2 checks axe can't make ────────────────────────────

/**
 * What the focused element looks like: whether it draws a focus indicator
 * (outline or box-shadow; a list row draws one for its stretched link), and
 * whether any of it shows, or other content covers all of it.
 */
function focusState(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body || el.id === "main-content") return null;
    const drawsRing = (node: Element | null) => {
      if (!node) return false;
      const s = getComputedStyle(node);
      return (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || (s.boxShadow !== "" && s.boxShadow !== "none");
    };
    const row = el.closest(".kg-list-row");
    const r = el.getBoundingClientRect();
    const points = [[0.5, 0.5], [0.2, 0.5], [0.8, 0.5], [0.5, 0.15], [0.5, 0.85]].map(([fx, fy]) => [r.left + r.width * fx, r.top + r.height * fy]);
    const shows = points.some(([x, y]) => {
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
      const hit = document.elementFromPoint(x, y);
      return !!hit && (hit === el || el.contains(hit) || hit.contains(el) || (!!row && row.contains(hit)));
    });
    const name = `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)}"`;
    return { name, ring: drawsRing(el) || drawsRing(row) || drawsRing(el.parentElement), shows };
  });
}

test.describe("Accessibility: Keyboard Navigation", () => {
  test("Tab key reaches the controls of a list", async ({
    page,
  }) => {
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });
    await page.waitForTimeout(500);

    // Tab into the sort buttons; they should receive focus-visible styling
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");

    const focused = await page.evaluate(() => {
      const el = document.activeElement;
      return el ? { tag: el.tagName, role: el.getAttribute("role"), ariaPressed: el.getAttribute("aria-pressed") } : null;
    });

    // Tab lands on a control: a link, a button or the filter.
    expect(focused).toBeTruthy();
    expect(["A", "BUTTON", "INPUT"]).toContain(focused!.tag);
  });

  test("the sorted column says how it's sorted", async ({ page }) => {
    await enterDemoMode(page);
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });
    await page.waitForTimeout(500);

    // Pods open worst first: sorted by Status, descending.
    await expect(page.locator('[role=columnheader][aria-sort="descending"]')).toHaveText(/Status/);
    await page.getByRole("button", { name: "Name", exact: true }).click();
    await expect(page.locator('[role=columnheader][aria-sort="ascending"]')).toHaveText(/Name/);
    await page.getByRole("button", { name: "Name", exact: true }).click();
    await expect(page.locator('[role=columnheader][aria-sort="descending"]')).toHaveText(/Name/);
  });
});

test.describe("Accessibility: WCAG 2.2 keyboard checks", () => {
  test.beforeEach(async ({ page }) => {
    await startInDemoMode(page);
  });

  for (const path of ["/", "/resources/pods", DEPLOYMENT, "/security", "/settings"]) {
    test(`every focus stop on ${path} shows a focus indicator (2.4.7)`, async ({ page }) => {
      await load(page, path);
      const missing = new Set<string>();
      for (let i = 0; i < 60; i++) {
        await page.keyboard.press("Tab");
        const state = await focusState(page);
        if (state && !state.ring) missing.add(state.name);
      }
      expect([...missing]).toEqual([]);
    });
  }

  test("tabbing down and back up a long list keeps focus out from under its header (2.4.11)", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 600 });
    await load(page, "/resources/pods");
    const hidden = new Set<string>();
    for (const key of ["Tab", "Shift+Tab"]) {
      for (let i = 0; i < 160; i++) {
        await page.keyboard.press(key);
        const state = await focusState(page);
        if (state && !state.shows) hidden.add(state.name);
      }
    }
    expect([...hidden]).toEqual([]);
  });

  test("the row j and k move to stays on screen (2.4.11)", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 600 });
    await load(page, "/resources/pods");
    await page.locator("main").click({ position: { x: 4, y: 4 } });
    for (const key of ["j", "k"]) {
      for (let i = 0; i < 30; i++) {
        await page.keyboard.press(key);
        const box = await page.evaluate(() => {
          const row = document.querySelector(".kg-list-row[data-focused]")!.getBoundingClientRect();
          const header = document.querySelector(".kg-list-header")!.getBoundingClientRect();
          const list = document.querySelector(".kg-list [role=grid]")!.getBoundingClientRect();
          return { top: row.top, bottom: row.bottom, visibleTop: header.bottom, visibleBottom: list.bottom };
        });
        expect(box.top).toBeGreaterThanOrEqual(box.visibleTop - 1);
        expect(box.bottom).toBeLessThanOrEqual(box.visibleBottom + 1);
      }
    }
  });

  test("a table scrolled sideways at 200% zoom keeps focus beside its pinned column (2.4.11)", async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 450 });
    await load(page, "/monitoring?tab=restarts");
    const hidden = new Set<string>();
    for (const key of ["Tab", "Shift+Tab"]) {
      for (let i = 0; i < 40; i++) {
        await page.keyboard.press(key);
        const state = await focusState(page);
        if (state && !state.shows) hidden.add(state.name);
      }
    }
    expect([...hidden]).toEqual([]);
  });

  for (const path of ["/", "/resources/pods", DEPLOYMENT, "/apps", "/timeline", "/monitoring", "/security", "/clusters", "/settings"]) {
    test(`${path} reflows at 200% zoom without scrolling sideways, except tables (1.4.10)`, async ({ page }) => {
      await page.setViewportSize({ width: 720, height: 450 });
      await load(page, path);
      const sideways = await page.evaluate(() => {
        const out: string[] = [];
        const root = document.documentElement;
        if (root.scrollWidth > root.clientWidth + 1) out.push("the page");
        for (const el of document.querySelectorAll<HTMLElement>("body *")) {
          const s = getComputedStyle(el);
          if (s.overflowX !== "auto" && s.overflowX !== "scroll") continue;
          if (el.scrollWidth <= el.clientWidth + 1 || el.getBoundingClientRect().height === 0) continue;
          if (el.closest(".xterm, .monaco-editor, [role=log]")) continue;
          if (el.matches("table, [role=table], [role=grid], [role=treegrid]") || el.querySelector(":scope > table, :scope > [role=table], :scope > [role=grid], :scope > [role=treegrid], :scope > div > table")) continue;
          out.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)}`);
        }
        return out;
      });
      expect(sideways).toEqual([]);
    });
  }

  test("with reduced motion, nothing animates (2.3.3)", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${BASE}/resources/pods`, { waitUntil: "networkidle" });
    const moving = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("body *")]
        .map((el) => getComputedStyle(el))
        .filter((s) => (s.animationName !== "none" && parseFloat(s.animationDuration) > 0.001) || parseFloat(s.transitionDuration) > 0.001).length,
    );
    expect(moving).toBe(0);
  });
});

// ─── Dragging: WCAG 2.5.7 ────────────────────────────────────────────────────

/**
 * Whatever can be dragged can be done with a click or a tap as well. Lists
 * have nothing to drag: their columns size themselves to the width. The
 * dock's top edge can still be dragged, and its More menu sets the height
 * too. (Dock tabs and panes have menu items for the same; the unit tests
 * cover those.)
 */
test.describe("Accessibility: nothing needs dragging (2.5.7)", () => {
  test.beforeEach(async ({ page }) => {
    await startInDemoMode(page);
  });

  for (const path of ["/timeline", "/apps", "/monitoring?tab=restarts", "/monitoring?tab=alerts", "/security?tab=images"]) {
    test(`the lists on ${path} have no column to drag wider, and fit`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await load(page, path);
      await expect(page.locator(".kg-list [role=rowgroup] > [role=row]").first()).toBeVisible();
      const found = await page.evaluate(() => ({
        resizers: [...document.querySelectorAll("body *")]
          .filter((el) => /resize/.test(getComputedStyle(el).cursor))
          .map((el) => `${el.tagName.toLowerCase()} "${el.getAttribute("aria-label") ?? ""}"`),
        lists: document.querySelectorAll(".kg-list").length,
        sideways: [...document.querySelectorAll(".kg-list > div")].filter((s) => s.scrollWidth > s.clientWidth + 1).length,
      }));
      expect(found.resizers).toEqual([]);
      // At a desktop width the columns fit without scrolling sideways.
      expect(found.lists).toBeGreaterThan(0);
      expect(found.sideways).toBe(0);
    });
  }

  test("the dock's height can be chosen with a click, and is kept", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await load(page, "/resources/pods");
    await openDock(page);
    const panel = page.locator('[data-tour="terminal"]');
    const height = async () => Math.round((await panel.boundingBox())?.height ?? 0);
    const more = page.getByRole("button", { name: "More terminal actions" });
    for (const [size, share] of [["Large", 0.6], ["Small", 0.25]] as const) {
      await more.click();
      await page.getByRole("menuitemradio", { name: size }).click();
      await expect.poll(height).toBe(Math.round(900 * share));
    }
    await page.reload({ waitUntil: "networkidle" });
    await expect(panel).toBeVisible();
    await expect.poll(height).toBe(225);
    await more.click();
    await expect(page.getByRole("menuitemradio", { name: "Small" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("menuitemradio", { name: "Large" })).toHaveAttribute("aria-checked", "false");
  });
});

// ─── WCAG 2.2 AAA Mode ───────────────────────────────────────────────────────

/**
 * Helper: navigate to a route then run axe on the rendered page.
 * Waits for network-idle so async data is loaded before scanning.
 */
async function auditPage(
  page: Page,
  path: string,
  {
    disableRules = [] as string[],
    navigate = true,
  } = {},
) {
  if (navigate) {
    await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
    // Allow any intro animations / skeleton states to settle
    await page.waitForTimeout(500);
  }

  return new AxeBuilder({ page })
    .withTags(WCAG_AAA_TAGS)
    .exclude("vite-error-overlay")
    .disableRules(disableRules)
    .analyze();
}

/**
 * Helper: enable AAA accessibility mode by setting the relevant data
 * attributes on <html>, matching what the Settings > Accessibility panel does.
 */
async function enableAAAMode(page: Page) {
  await page.evaluate(() => {
    document.documentElement.setAttribute("data-contrast", "aaa");
    document.documentElement.setAttribute("data-a11y-text", "enhanced");
    document.documentElement.setAttribute("data-a11y-motion", "reduce");
  });
}

test.describe("Accessibility: AAA Enhanced Contrast Mode", () => {
  test("Overview in AAA mode has no critical/serious violations", async ({
    page,
  }) => {
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
    await enableAAAMode(page);
    await page.waitForTimeout(300);

    const results = await auditPage(page, "/", { navigate: false });
    const critical = results.violations.filter(
      (v) => v.impact === "critical" || v.impact === "serious",
    );
    expect(critical, prettyViolations(critical)).toHaveLength(0);
  });

  test("Settings page in AAA mode passes enhanced checks", async ({ page }) => {
    await page.goto(`${BASE}/settings?tab=accessibility`, { waitUntil: "networkidle" });
    await enableAAAMode(page);
    await page.waitForTimeout(300);

    const results = await auditPage(page, "/settings?tab=accessibility", { navigate: false });
    const critical = results.violations.filter(
      (v) => v.impact === "critical" || v.impact === "serious",
    );
    expect(critical, prettyViolations(critical)).toHaveLength(0);
  });

  test("AAA dark mode has no contrast violations", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
    await enableAAAMode(page);
    await page.waitForTimeout(300);

    const results = await auditPage(page, "/", { navigate: false });
    const contrastViolations = results.violations.filter((v) =>
      v.id.includes("contrast"),
    );
    expect(contrastViolations, prettyViolations(contrastViolations)).toHaveLength(0);
  });
});

test.describe("Accessibility: AAA Data Attributes", () => {
  test("data-contrast='aaa' attribute applies enhanced tokens", async ({ page }) => {
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
    await enableAAAMode(page);
    await page.waitForTimeout(200);

    // Verify the data attribute is on the HTML element
    const hasContrastAttr = await page.evaluate(
      () => document.documentElement.getAttribute("data-contrast") === "aaa",
    );
    expect(hasContrastAttr).toBe(true);

    // Verify focus rings are enhanced (3px)
    const focusWidth = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--focus-ring-width").trim(),
    );
    expect(focusWidth).toBe("3px");
  });

  test("data-a11y-text='enhanced' attribute increases line height", async ({ page }) => {
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-a11y-text", "enhanced");
    });
    await page.waitForTimeout(200);

    const { lineHeight, fontSize } = await page.evaluate(() => {
      const cs = getComputedStyle(document.body);
      return { lineHeight: parseFloat(cs.lineHeight), fontSize: parseFloat(cs.fontSize) };
    });
    // line-height should be at least 1.8 times the body text size (23.4px at 13px)
    expect(lineHeight / fontSize).toBeGreaterThanOrEqual(1.79);
  });

  test("data-a11y-motion='reduce' disables animations", async ({ page }) => {
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-a11y-motion", "reduce");
    });
    await page.waitForTimeout(200);

    // Verify a typical animated element has near-zero animation-duration
    const hasForcedReduction = await page.evaluate(() => {
      const el = document.createElement("div");
      el.className = "animate-fade-in";
      document.body.appendChild(el);
      const duration = getComputedStyle(el).animationDuration;
      document.body.removeChild(el);
      if (duration === "0s" || duration === "0.01ms") return true;
      const seconds = duration.endsWith("ms")
        ? Number.parseFloat(duration) / 1000
        : Number.parseFloat(duration);
      return Number.isFinite(seconds) && seconds <= 0.00001;
    });
    expect(hasForcedReduction).toBe(true);
  });
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

interface AxeViolation {
  id: string;
  impact?: string | null;
  description: string;
  nodes: { html: string; target: unknown[]; failureSummary?: string }[];
}

function prettyViolations(violations: AxeViolation[]): string {
  if (violations.length === 0) return "No violations";
  return violations
    .map(
      (v) =>
        `[${v.impact}] ${v.id}: ${v.description} (${v.nodes.length})\n${v.nodes
          .slice(0, 3)
          .map((n) => `  → ${n.target.join(" > ")}\n    ${(n.failureSummary ?? "").split("\n").slice(1, 2).join("").trim()}`)
          .join("\n")}`,
    )
    .join("\n\n");
}
