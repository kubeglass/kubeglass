// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { lazy } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { HubPage, type HubPanels } from "@/components/shared/HubPage";
import { hubTabs, navDestinations, navItemForPath, pageTitle, visibleSections } from "@/lib/navigation";
import type { CapabilityProfile } from "@/types/capability-profile";

let cluster: Record<string, boolean> | undefined = {};
vi.mock("@/hooks/kube-query/resource-hooks", () => ({ useClusterInfo: () => ({ data: cluster }) }));
let metricsSource: { prometheus?: { location: string } } | undefined;
vi.mock("@/hooks/observability/useUsageHistory", () => ({ useMetricsSource: () => ({ data: metricsSource }) }));
vi.mock("@/contexts/CapabilityProfileContext", () => ({ useProfile: () => ({ loading: false, scope: "cluster-admin", canListNodes: true, canListRoles: true, canListClusterRoles: true }) }));

const panel = (name: string) => lazy(async () => ({ default: () => <p>{name} content</p> }));
const PANELS: HubPanels = {
  checks: panel("Checks"),
  access: panel("Access"),
  certificates: panel("Certificates"),
  vulnerabilities: panel("Vulnerabilities"),
  images: panel("Images"),
  policies: panel("Policies"),
};

function renderHub(url: string) {
  return render(<MemoryRouter initialEntries={[url]}><HubPage hubId="security" panels={PANELS} /></MemoryRouter>);
}

describe("HubPage", () => {
  beforeEach(() => { cluster = {}; });

  it("shows the hub's title, its tabs and the first tab", async () => {
    renderHub("/security");
    expect(screen.getByRole("heading", { name: "Security" })).toBeInTheDocument();
    expect(await screen.findByText("Checks content")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Certificates/ })).toBeInTheDocument();
  });

  it("opens the tab named in the URL and switches tabs", async () => {
    renderHub("/security?tab=certificates");
    expect(await screen.findByText("Certificates content")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Images/ }));
    expect(await screen.findByText("Images content")).toBeInTheDocument();
  });

  it("hides tabs for features the cluster doesn't have", async () => {
    renderHub("/security?tab=policies");
    // No OPA or Kyverno: no Policies tab, and the URL falls back to the first tab.
    expect(screen.queryByRole("tab", { name: /Policies/ })).not.toBeInTheDocument();
    expect(await screen.findByText("Checks content")).toBeInTheDocument();
  });

  // A link to a tab this cluster or user doesn't have opened another without a word.
  it("says why a tab a link asked for isn't there, once it knows", async () => {
    renderHub("/security?tab=policies");
    expect(await screen.findByRole("note")).toHaveTextContent("Policies isn't available here, so Checks opened instead. Neither Gatekeeper nor Kyverno is installed in this cluster.");

    cleanup();
    // While the cluster's info loads, its tabs aren't known missing.
    cluster = undefined;
    renderHub("/security?tab=policies");
    expect(await screen.findByText("Checks content")).toBeInTheDocument();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("says a tab for KubeGlass admins is for admins", async () => {
    render(<MemoryRouter initialEntries={["/clusters?tab=drift"]}><HubPage hubId="clusters" panels={{ fleet: panel("All clusters"), drift: panel("Drift") }} /></MemoryRouter>);
    expect(await screen.findByRole("note")).toHaveTextContent("It is for KubeGlass admins.");
  });
});

describe("Monitoring's query tab", () => {
  const MONITORING: HubPanels = { restarts: panel("Restarts"), query: panel("Query") };
  const renderMonitoring = () => render(<MemoryRouter initialEntries={["/monitoring?tab=query"]}><HubPage hubId="monitoring" panels={MONITORING} note={<p>Usage from metrics-server</p>} /></MemoryRouter>);

  it("shows when KubeGlass has a Prometheus the user may query", async () => {
    metricsSource = { prometheus: { location: "monitoring/prometheus" } };
    renderMonitoring();
    expect(await screen.findByText("Query content")).toBeInTheDocument();
    expect(screen.getByText("Usage from metrics-server")).toBeInTheDocument();
  });

  it("is hidden without one, or while it isn't known", async () => {
    for (const source of [{}, undefined]) {
      metricsSource = source;
      const { unmount } = renderMonitoring();
      expect(await screen.findByText("Restarts content")).toBeInTheDocument();
      expect(screen.queryByRole("tab", { name: /Query/ })).not.toBeInTheDocument();
      unmount();
    }
  });
});

describe("navigation", () => {
  it("lists the Map as a tab of Applications, so the palette finds it", () => {
    const map = navDestinations({}).find((d) => d.id === "apps.map");
    expect(map).toMatchObject({ label: "Map", path: "/apps?tab=map", parent: "Applications" });
    expect(map?.keywords).toEqual(expect.arrayContaining(["topology", "graph"]));
  });

  it("knows which page a hub URL belongs to", () => {
    expect(navItemForPath("/timeline")?.id).toBe("timeline");
    expect(navItemForPath("/security")?.id).toBe("security");
    expect(navItemForPath("/")?.id).toBe("overview");
    // A page under a hub is the hub's; a longer name that starts the same isn't.
    expect(navItemForPath("/apps/shop/web")?.id).toBe("apps");
    expect(navItemForPath("/timelines")).toBeUndefined();
  });

  it("names pages for the window title and screen readers", () => {
    expect(pageTitle("/", "")).toBe("Overview");
    expect(pageTitle("/monitoring", "?tab=rightsizing")).toBe("Rightsizing · Monitoring");
    expect(pageTitle("/resources/statefulsets/shop/db", "")).toBe("db · StatefulSet");
    expect(pageTitle("/resources/nodes/n1", "")).toBe("n1 · Node");
    expect(pageTitle("/resources/pods", "")).toBe("Pods");
    expect(pageTitle("/resources/widgets.example.com/shop/w-1", "")).toBe("w-1 · widgets.example.com");
    // An application's page is named after it; its own ?tab= isn't the hub's.
    expect(pageTitle("/apps/shop/web", "")).toBe("web · Application");
    expect(pageTitle("/apps/shop/checkout", "?tab=map")).toBe("checkout · Application");
    expect(pageTitle("/compare", "")).toBe("Compare resources");
  });

  it("offers Security › Access to a user who may not read roles, who sees their own access there", () => {
    const profile = { loading: false, scope: "namespace-read", canListRoles: false, canListClusterRoles: false } as unknown as CapabilityProfile;
    expect(hubTabs("security", { profile }).map((tb) => tb.id)).toContain("access");
  });

  // Its check asked for get on nodes/proxy in metrics.k8s.io, which view
  // and edit don't grant, so only cluster admins saw the tab.
  it("offers Monitoring › Rightsizing to a user who may read one namespace, whose page says what it can't read", () => {
    const profile = { loading: false, scope: "namespace-read", canListAllPods: false, canListNodes: false } as unknown as CapabilityProfile;
    expect(hubTabs("monitoring", { profile }).map((tb) => tb.id)).toContain("rightsizing");
  });

  // At 1440x900 Timeline, Monitoring, Security and Clusters sat under the whole kinds tree, out of sight.
  it("puts the pages people go to most above the kinds", () => {
    const ids = visibleSections({}).map((s) => s.id);
    expect(ids.indexOf("operate")).toBeLessThan(ids.indexOf("resources"));
  });

  it("lists every page once, in a few sections", () => {
    const sections = visibleSections({});
    const ids = sections.flatMap((s) => s.items.map((it) => it.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeLessThanOrEqual(16);
  });
});
