// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Feature pages smoke tests.
 *
 * Every page and tab in the sidebar loads in demo mode without an error
 * boundary.
 *
 * @module e2e/feature-pages
 */
import { expect, test } from "@playwright/test";

import { BASE, enterDemoMode, startInDemoMode } from "./support/demo";

const pages = [
  "/",
  "/resources",
  "/resources/pods",
  "/resources/deployments",
  "/resources/services",
  "/resources/persistentvolumeclaims",
  "/resources/configmaps",
  "/resources/secrets",
  "/resources/nodes",
  "/resources/namespaces",
  "/resources/events",
  "/resources/roles",
  "/resources/customresourcedefinitions",
  "/resources/deployments/production/api-gateway",
  "/resources/nodes/node-1.us-east-1a",
  "/apps",
  "/apps/production/api-gateway?source=argocd",
  "/apps/ingress-nginx/ingress-nginx?source=helm",
  "/apps?tab=catalog",
  "/apps?tab=gitops",
  "/timeline",
  "/timeline?show=warnings",
  "/timeline?tab=audit",
  "/monitoring",
  "/monitoring?tab=restarts",
  "/monitoring?tab=alerts",
  "/monitoring?tab=rightsizing",
  "/security",
  "/security?tab=access",
  "/security?tab=certificates",
  "/clusters",
  "/clusters?tab=compare",
  "/clusters?tab=drift",
  "/clusters?tab=upgrade",
  "/projects",
  "/projects/storefront",
  "/settings",
];

test.describe("Feature pages: smoke tests", () => {
  test.beforeEach(async ({ page }) => {
    await enterDemoMode(page);
  });

  for (const path of pages) {
    test(`${path} loads without crashing`, async ({ page }) => {
      await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
      await expect(page.getByText("Something went wrong")).not.toBeVisible({ timeout: 3_000 });
      await expect(page.locator("main")).toBeVisible();
      await expect(page.locator("main h1").first()).toBeVisible();
    });
  }
});

// Opened at its address, a project's page read the namespace list before the
// server confirmed the cluster and then waited for it to answer again, which
// the demo's never does: it stayed loading.
test.describe("Feature pages: Projects", () => {
  test("a project opened at its address shows its namespaces", async ({ page }) => {
    await startInDemoMode(page);
    await page.goto(`${BASE}/projects/storefront`, { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { level: 1, name: "storefront" })).toBeVisible({ timeout: 10_000 });
    const main = page.locator("main");
    for (const ns of ["production", "staging", "dev"]) await expect(main.getByText(ns, { exact: true }).first()).toBeVisible();
    await expect(main.getByRole("status", { name: /loading/i })).toHaveCount(0);
  });

  // A project merges its namespaces' problems; it had them oldest first.
  test("lists its problems in the order the Overview does", async ({ page }) => {
    await startInDemoMode(page);
    const names = async () => {
      const region = page.getByRole("region", { name: /Needs attention/ });
      await expect(region.getByRole("listitem").first()).toBeVisible({ timeout: 10_000 });
      // A problem's row is a dot, its text, which starts with its object's link, and its buttons.
      return region.getByRole("listitem").evaluateAll((items) => items
        .filter((li) => li.children.length === 3 && li.children[0].matches("span[aria-hidden]"))
        .map((li) => li.children[1].querySelector("a")?.textContent ?? ""));
    };
    await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
    const overview = await names();
    await page.goto(`${BASE}/projects/storefront`, { waitUntil: "networkidle" });
    const project = await names();
    // Errors, newest first: search-indexer has been down since it was made, 5 minutes ago.
    expect(project).toEqual(["search-indexer", "ml-pipeline-runner-qr901", "notification-svc", "user-service"]);
    expect(project).toEqual(overview.filter((name) => project.includes(name)));
  });
});

test.describe("Feature pages: tabs", () => {
  test.beforeEach(async ({ page }) => {
    await enterDemoMode(page);
  });

  test("a hub's tab is in the URL", async ({ page }) => {
    await page.goto(`${BASE}/security`, { waitUntil: "networkidle" });
    await page.getByRole("tab", { name: "Certificates" }).click();
    await expect(page).toHaveURL(/\/security\?(.*&)?tab=certificates/);
    await expect(page.getByRole("tab", { name: "Certificates", selected: true })).toBeVisible();
  });

  test("a page's own tabs inside a hub don't change the hub's tab", async ({ page }) => {
    await page.goto(`${BASE}/apps?tab=gitops`, { waitUntil: "networkidle" });
    await page.getByRole("group", { name: "Views", exact: true }).getByRole("button", { name: "Clusters", exact: true }).click();
    await expect(page).toHaveURL(/view=clusters/);
    await expect(page).not.toHaveURL(/tab=clusters/);
    await expect(page.getByRole("tab", { name: "GitOps", selected: true })).toBeVisible();
  });

  test("Compare switches its views with buttons, not a second row of tabs", async ({ page }) => {
    await page.goto(`${BASE}/clusters?tab=compare`, { waitUntil: "networkidle" });
    await expect(page.getByRole("tablist")).toHaveCount(1);
    await page.getByRole("group", { name: "Views", exact: true }).getByRole("button", { name: "Against a reference", exact: true }).click();
    await expect(page).toHaveURL(/view=drift/);
    await expect(page.getByRole("tab", { name: "Compare", selected: true })).toBeVisible();
    await expect(page.getByRole("form", { name: "Against a reference" })).toBeVisible();
  });
});

test.describe("Feature pages: security checks", () => {
  test.beforeEach(async ({ page }) => {
    await enterDemoMode(page);
  });

  test("checks say how many findings are critical and list them by rule, worst first", async ({ page }) => {
    await page.goto(`${BASE}/security?tab=checks`, { waitUntil: "networkidle" });
    await expect(page.getByText("1 critical finding and 9 warnings", { exact: true })).toBeVisible();
    await expect(page.getByText("/100")).toHaveCount(0);

    const rules = page.locator("[data-rule]");
    await expect(rules.first()).toHaveAttribute("data-rule", "SEC-002");
    await expect(page.locator("[data-rule]").evaluateAll((els) => els.map((e) => e.getAttribute("data-rule")))).resolves.toEqual([
      "SEC-002", "SEC-001", "POD-005", "NET-002", "CFG-001", "POD-006", "SEC-004", "WRK-006",
    ]);

    // Rules that aren't critical start closed; opening one lists its objects as links.
    const unused = page.locator('[data-rule="CFG-001"]');
    await expect(unused.getByText("5 ConfigMaps")).toBeVisible();
    await expect(unused.getByRole("link")).toHaveCount(0);
    await unused.getByRole("button", { expanded: false }).click();
    await expect(unused.getByRole("link", { name: "staging-env" })).toHaveAttribute("href", "/resources/configmaps/staging/staging-env");
  });
});

test.describe("Feature pages: Helm releases", () => {
  test.beforeEach(async ({ page }) => {
    await enterDemoMode(page);
  });

  test("a release opens with its notes, and upgrades from its chart's repository", async ({ page }) => {
    await page.goto(`${BASE}/apps?tab=helm`, { waitUntil: "networkidle" });
    // On its name: the middle of the row has the update column's Upgrade button.
    await page.getByRole("row", { name: /ingress-nginx-4\.12\.0/ }).getByRole("gridcell", { name: "ingress-nginx", exact: true }).click();
    await expect(page).toHaveURL(/release=ingress-nginx%2Fingress-nginx/);
    await expect(page.getByRole("region", { name: "Release overview" })).toContainText("ingress-nginx-4.12.0");

    await page.getByRole("button", { name: "Notes", exact: true }).click();
    await expect(page.getByText(/ingress-nginx controller has been installed/)).toBeVisible();

    await page.getByRole("button", { name: "Upgrade", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("Repository")).toHaveValue("https://kubernetes.github.io/ingress-nginx");
    await dialog.getByLabel("Version").selectOption("4.12.1");
    await dialog.getByRole("button", { name: "Dry run" }).click();
    await expect(dialog.getByRole("status")).toContainText("revision 4 with ingress-nginx-4.12.1");
    await expect(dialog.getByText(/Objects: 1 changed, 1 added/)).toBeVisible();
  });

  test("the list offers chart updates, and the catalog installs after a dry run", async ({ page }) => {
    await page.goto(`${BASE}/apps?tab=helm`, { waitUntil: "networkidle" });
    await expect(page.getByRole("row", { name: /ingress-nginx-4\.12\.0/ })).toContainText("4.12.0 → 4.12.1");
    await page.getByRole("button", { name: "Upgrade ingress-nginx to 4.12.1" }).click();
    await expect(page.getByRole("dialog").getByLabel("Version")).toHaveValue("4.12.1");
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();

    await page.goto(`${BASE}/apps?tab=catalog&repo=ingress-nginx`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Install", exact: true }).first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("Version")).toHaveValue("4.12.1");
    await dialog.getByRole("button", { name: "Dry run" }).click();
    await expect(dialog.getByRole("status")).toContainText("would make 3 objects");
    await expect(dialog.getByRole("list", { name: "Objects the release would make" })).toContainText("hook: test");
  });
});

test.describe("Feature pages: Applications", () => {
  test.beforeEach(async ({ page }) => {
    await enterDemoMode(page);
  });

  test("lists applications with problems first, and opens one on its own page", async ({ page }) => {
    await page.goto(`${BASE}/apps`, { waitUntil: "networkidle" });
    await expect(page.getByRole("tab", { name: "Applications", selected: true })).toBeVisible();
    const first = page.locator("main [role=rowgroup] > [role=row]").first();
    await expect(first).toContainText("notification-svc");
    await expect(first).toContainText("Crash-looping");

    await page.getByRole("button", { name: /need attention/ }).click();
    await expect(page).toHaveURL(/problems=1/);
    // notification-svc, search-indexer, and user-service, whose autoscaler can't read its metrics.
    await expect(page.locator("main [role=rowgroup] > [role=row]")).toHaveCount(3);
    await expect(page.locator("main [role=rowgroup] > [role=row]", { hasText: "user-service" })).toContainText("Can't scale");

    await first.getByRole("link", { name: "notification-svc", exact: true }).click();
    await expect(page).toHaveURL(/\/apps\/production\/notification-svc\?source=argocd/);
    await expect(page.getByRole("heading", { level: 1, name: "notification-svc" })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Not working" })).toBeVisible();
    await expect(page.getByRole("region", { name: /Needs attention/ })).toContainText("Crash-looping");
    await expect(page.getByRole("list", { name: "Pods" })).toContainText("CrashLoopBackOff");
    await expect(page.getByRole("region", { name: /Recent changes/ })).toContainText("SMTP_HOST");

    await page.getByRole("button", { name: "Restart" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Deployment notification-svc");
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("list", { name: "Workloads" }).getByRole("link", { name: "notification-svc" }).click();
    await expect(page).toHaveURL(/\/resources\/deployments\/production\/notification-svc/);
  });

  test("a Helm application links to its release to upgrade or roll back", async ({ page }) => {
    await page.goto(`${BASE}/apps/ingress-nginx/ingress-nginx?source=helm`, { waitUntil: "networkidle" });
    await expect(page.getByRole("link", { name: "Helm release ingress-nginx" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Addresses" })).toContainText("LoadBalancer");
    await page.getByRole("link", { name: "Roll back" }).click();
    await expect(page).toHaveURL(/release=ingress-nginx%2Fingress-nginx/);
    await expect(page.getByRole("region", { name: "Release overview" })).toContainText("ingress-nginx-4.12.0");
  });
});

test.describe("Feature pages: Flaky workloads", () => {
  test.beforeEach(async ({ page }) => {
    await enterDemoMode(page);
  });

  test("lists a workload whose readiness probe keeps failing", async ({ page }) => {
    await page.goto(`${BASE}/monitoring?tab=restarts`, { waitUntil: "networkidle" });
    const row = page.locator("main [role=rowgroup] > [role=row]", { hasText: "notification-svc" });
    await expect(row).toContainText("Readiness probe failed");
    await expect(row).toContainText("Also under Needs attention");
  });
});

test.describe("Feature pages: Change history", () => {
  test.beforeEach(async ({ page }) => {
    await enterDemoMode(page);
  });

  test("lists what changed, and an object's history on its page", async ({ page }) => {
    await page.goto(`${BASE}/timeline?show=changes`, { waitUntil: "networkidle" });
    // The api-gateway rollout, 30 minutes ago; search-indexer, created since, is newer.
    const rollout = page.locator("main [role=rowgroup] > [role=row]").filter({ hasText: "Image of api-gateway" });
    await expect(rollout).toHaveCount(1);
    await expect(rollout).toContainText("api-gateway");
    const rows = await page.locator("main [role=rowgroup] > [role=row]").count();
    await page.getByRole("button", { name: "Include automatic changes" }).click();
    await expect(page.locator("main [role=rowgroup] > [role=row]")).toHaveCount(rows + 1);

    await page.goto(`${BASE}/resources/deployments/production/api-gateway?tab=history`, { waitUntil: "networkidle" });
    await expect(page.getByRole("list", { name: "Changes to this object" })).toContainText("by kubectl-set");
  });
});
