// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

interface Health { healthy: boolean; reason?: string; why?: { reason: string; date?: string } }
const { appStoreState, hookState, navigateFn, responsiveState } = vi.hoisted(() => ({
  navigateFn: vi.fn(),
  responsiveState: { isMobile: true },
  hookState: {
    namespaces: [{ metadata: { name: "default" } }, { metadata: { name: "kube-system" } }],
    namespacesError: null as Error | null,
    problems: [] as Array<{ name: string; summary: { tone: string } }>,
    newProblems: [] as string[],
    /** Clusters lists show besides the current one. */
    listOthers: [] as string[],
    contexts: [] as { name: string }[],
    // What the connection check said, when not that all is well.
    health: undefined as Health | undefined,
  },
  appStoreState: {
    currentContext: "prod-cluster",
    currentNamespace: "default",
    demoActive: false,
    impersonation: null as { user: string; groups: string[] } | null,
    setCurrentNamespace: vi.fn(),
    setCommandPaletteOpen: vi.fn(),
    theme: "dark",
    setTheme: vi.fn(),
    notificationsPanelOpen: false,
    setNotificationsPanelOpen: vi.fn(),
    readNotificationUIDs: [] as string[],
    pinnedNamespaces: [] as string[],
    recentNamespaces: {},
    pinNamespace: vi.fn(),
    unpinNamespace: vi.fn(),
    sidebarOpen: false,
    setSidebarOpen: vi.fn(),
    setShortcutsModalOpen: vi.fn(),
    setAllowedNamespaces: vi.fn(),
  },
}));

vi.mock("react-router", () => ({
  useLocation: () => ({ pathname: "/", search: "", hash: "", state: null, key: "default" }),
  useNavigate: () => navigateFn,
}));

vi.mock("@/components/brand/BrandHexagon", () => ({
  BrandHexagon: () => <div>Brand</div>,
}));

vi.mock("@/components/cluster/FleetClusterSwitcher", () => ({
  FleetClusterSwitcher: ({ open }: { open: boolean }) => (open ? <div>FleetClusterSwitcher</div> : null),
}));

vi.mock("@/components/layout/PortForwardsMenu", () => ({
  PortForwardsMenu: () => null,
}));

vi.mock("@/components/layout/RBACScopeBadge", () => ({
  RBACScopeBadge: () => <div>RBAC</div>,
}));

vi.mock("@/components/layout/UserMenu", () => ({
  getUserInitial: () => "K",
  UserMenu: ({ open }: { open: boolean }) => (open ? <div>UserMenu</div> : null),
}));

vi.mock("@/components/shared/ShellStatusChip", () => ({
  ShellStatusChip: () => <div>Shell</div>,
}));

vi.mock("@/hooks/useFocusTrap", () => ({
  useFocusTrap: () => ({ current: null }),
}));

vi.mock("@/hooks/ui/useIsMobile", () => ({
  useIsMobile: () => responsiveState.isMobile,
}));

vi.mock("@/hooks/kube-query/resource-hooks", () => ({
  useAllowedNamespaces: () => [],
  useNamespaces: () => ({ data: hookState.namespaces, error: hookState.namespacesError }),
  useContexts: () => ({ data: hookState.contexts }),
}));

vi.mock("@/lib/list-clusters", () => ({
  useListClusters: () => ({ all: [appStoreState.currentContext, ...hookState.listOthers], others: hookState.listOthers }),
}));

vi.mock("@/hooks/cluster/useProblemInbox", () => ({
  inboxKey: (p: { name: string }) => p.name,
  alertInboxKey: (a: { name: string }) => a.name,
  useProblemInbox: () => ({ rows: hookState.problems, alerts: [], unseen: new Set(hookState.newProblems) }),
}));

vi.mock("@/hooks/cluster/useKnownContext", () => ({
  useKnownContext: () => appStoreState.currentContext || undefined,
}));

vi.mock("@/hooks/cluster/useHealthCheck", () => ({
  useHealthCheck: () => ({ data: hookState.health ?? { healthy: true }, isError: false }),
}));

vi.mock("@/hooks/security/usePermissions", () => ({
  useWhoAmI: () => ({ data: { user: "k", authMode: "" } }),
}));

vi.mock("@/stores/appStore", () => ({
  selectResolvedTheme: (state: { theme: string }) => state.theme,
  useAppStore: Object.assign(
    (selector: (state: typeof appStoreState) => unknown) => selector(appStoreState),
    { getState: () => appStoreState },
  ),
}));

vi.mock("@/stores/terminalStore", () => ({
  isDockSession: (s: { inline?: boolean }) => !s.inline,
  useTerminalStore: (selector: (state: { isPanelOpen: boolean; setPanelOpen: ReturnType<typeof vi.fn>; sessions: unknown[] }) => unknown) => selector({
    isPanelOpen: false,
    setPanelOpen: vi.fn(),
    sessions: [],
  }),
}));

import { changeDialogOpen } from "@/lib/key-scope";

import { TopBar } from "../layout/TopBar";

async function renderTopBar() {
  await act(async () => {
    render(<TopBar />);
    await Promise.resolve();
  });
}

describe("TopBar", () => {
  beforeEach(() => {
    navigateFn.mockReset();
    responsiveState.isMobile = true;
    appStoreState.currentNamespace = "default";
    appStoreState.demoActive = false;
    appStoreState.impersonation = null;
    appStoreState.setCurrentNamespace.mockReset();
    appStoreState.setSidebarOpen.mockReset();
    appStoreState.pinNamespace.mockReset();
    appStoreState.unpinNamespace.mockReset();
    hookState.namespaces = [{ metadata: { name: "default" } }, { metadata: { name: "kube-system" } }];
    hookState.namespacesError = null;
    appStoreState.setAllowedNamespaces.mockReset();
    hookState.problems = [];
    hookState.newProblems = [];
    hookState.listOthers = [];
  });

  // The cluster's settings and the Fleet list say Production; the pill said production.
  // Its name starts with what it shows (WCAG 2.5.3).
  it("marks a production cluster's pill Production, as its settings do", async () => {
    responsiveState.isMobile = false;
    await renderTopBar();
    expect(screen.getByRole("button", { name: "prod-cluster, production. Switch cluster" })).toHaveTextContent("prod-cluster Production");
  });

  it("says on the cluster pill how many more clusters lists show", async () => {
    responsiveState.isMobile = false;
    await renderTopBar();
    expect(screen.getByRole("button", { name: "prod-cluster, production. Switch cluster" })).not.toHaveTextContent("+");

    hookState.listOthers = ["prod-eu", "staging"];
    await renderTopBar();
    const pills = screen.getAllByRole("button", { name: "prod-cluster +2, production. Switch cluster. Lists also show 2 more clusters" });
    expect(pills.at(-1)).toHaveTextContent("prod-cluster +2 Production");
  });

  it("counts the problems that started since you last looked on the bell", async () => {
    responsiveState.isMobile = false;
    hookState.problems = [{ name: "api", summary: { tone: "error" } }, { name: "web", summary: { tone: "warn" } }];
    hookState.newProblems = ["api"];
    await renderTopBar();
    const bell = screen.getByRole("button", { name: "Notifications: 1 new problem" });
    expect(bell).toHaveTextContent("1");
  });

  it("gives the mobile namespace picker a search field that controls the list", async () => {
    await renderTopBar();

    fireEvent.click(screen.getByRole("button", { name: /Namespace: default/i }));

    const list = screen.getByRole("group", { name: /^Namespaces$/i });
    const input = screen.getByRole("textbox", { name: /Search namespaces/i });

    expect(screen.getByRole("dialog", { name: /Select a namespace/i })).toBeTruthy();
    expect(list).toBeTruthy();
    expect(input.getAttribute("aria-controls")).toBe(list.id);
    expect(screen.getByRole("button", { name: "default" })).toHaveAttribute("aria-current", "true");
  });

  it("supports keyboard selection from the mobile namespace search field", async () => {
    await renderTopBar();

    fireEvent.click(screen.getByRole("button", { name: /Namespace: default/i }));

    const input = screen.getByRole("textbox", { name: /Search namespaces/i });
    fireEvent.change(input, { target: { value: "kube" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(appStoreState.setCurrentNamespace).toHaveBeenCalledWith("kube-system");
  });

  // "kg-games" with kg-games-many also there: Enter did nothing, and the down
  // arrow went to All namespaces, at the unfiltered top of the list.
  it("highlights the best match as you type, which Enter takes and the arrows move from", async () => {
    for (const mobile of [false, true]) {
      responsiveState.isMobile = mobile;
      hookState.namespaces = ["shop-staging", "shop", "default"].map((name) => ({ metadata: { name } }));
      appStoreState.setCurrentNamespace.mockReset();
      await renderTopBar();
      fireEvent.click(screen.getByRole("button", { name: /Namespace: default/i }));
      const input = screen.getByRole("textbox", { name: /Search namespaces/i });
      fireEvent.change(input, { target: { value: "shop" } });
      // The name itself first, and All namespaces gone while the filter can't mean it.
      const options = () => screen.getAllByRole("button").filter((b) => b.hasAttribute("data-ns-option"));
      expect(options().map((b) => b.dataset.nsOption)).toEqual(["shop", "shop-staging"]);
      expect(options()[0]).toHaveAttribute("data-highlighted");
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(options()[1]).toHaveFocus();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(appStoreState.setCurrentNamespace).toHaveBeenCalledWith("shop");
      cleanup();
    }
  });

  it("keeps All namespaces while the filter could mean it", async () => {
    responsiveState.isMobile = false;
    await renderTopBar();
    fireEvent.click(screen.getByRole("button", { name: /Namespace: default/i }));
    const input = screen.getByRole("textbox", { name: /Search namespaces/i });
    fireEvent.change(input, { target: { value: "all" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(appStoreState.setCurrentNamespace).toHaveBeenCalledWith("all");
  });

  it("lists the favorite namespaces first, with the keys that pick them in lists", async () => {
    responsiveState.isMobile = false;
    appStoreState.recentNamespaces = { "prod-cluster": ["kube-system"] };
    await renderTopBar();
    fireEvent.click(screen.getByRole("button", { name: /Namespace: default/i }));
    const options = screen.getAllByRole("button").filter((b) => b.hasAttribute("data-ns-option"));
    expect(options.map((b) => b.textContent)).toEqual(["All namespaces0", "kube-system1", "default"]);
    appStoreState.recentNamespaces = {};
  });

  it("opens the desktop namespace picker when the global event fires", async () => {
    responsiveState.isMobile = false;

    await renderTopBar();

    await act(async () => {
      window.dispatchEvent(new Event("kubeglass:open-namespace-picker"));
    });

    expect(await screen.findByRole("textbox", { name: /Search namespaces/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Namespace: default/i })).toHaveAttribute("data-namespace-selector", "true");
  });

  it("closes the desktop namespace picker on Escape in its list, and the page under it stays", async () => {
    responsiveState.isMobile = false;
    await renderTopBar();
    fireEvent.click(screen.getByRole("button", { name: /Namespace: default/i }));
    const option = screen.getAllByRole("button").find((b) => b.hasAttribute("data-ns-option"))!;
    option.focus();
    expect(fireEvent.keyDown(option, { key: "Escape" })).toBe(false);
    expect(screen.queryByRole("textbox", { name: /Search namespaces/i })).toBeNull();
  });

  it("uses a namespace typed in full with Enter when the user can't list namespaces", async () => {
    responsiveState.isMobile = false;
    const { ApiError } = await import("@/lib/api");
    hookState.namespaces = [];
    hookState.namespacesError = new ApiError(403, "Forbidden", { error: "forbidden", message: "namespaces is forbidden" });
    await renderTopBar();
    fireEvent.click(screen.getByRole("button", { name: /Namespace: default/i }));
    const field = screen.getByRole("textbox", { name: /Search namespaces/i });
    fireEvent.change(field, { target: { value: "kg-news" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(appStoreState.setAllowedNamespaces).toHaveBeenCalledWith("prod-cluster", ["kg-news"]);
    expect(appStoreState.setCurrentNamespace).toHaveBeenCalledWith("kg-news");
  });

  it("makes the global search scope explicit", async () => {
    responsiveState.isMobile = false;

    await renderTopBar();

    // Off a Mac the palette's key is Ctrl+K, in the name and on the box.
    // Their names have what they show, in its words (WCAG 2.5.3).
    expect(screen.getByRole("button", { name: "Search resources, pages, commands, Ctrl+K" })).toHaveTextContent("Search resources, pages, commands… Ctrl+K");
    const namespace = screen.getByRole("button", { name: "Namespace: default, 2 namespaces" });
    expect(namespace).toHaveTextContent("Namespace default 2");
    expect(namespace).toHaveAttribute("title", "Namespace for every page (n)");
  });

  it("does not show the access badge during normal operation", async () => {
    responsiveState.isMobile = false;

    await renderTopBar();

    expect(screen.queryByText("RBAC")).toBeNull();
  });

  it("shows the access badge in demo mode", async () => {
    responsiveState.isMobile = false;
    appStoreState.demoActive = true;

    await renderTopBar();

    expect(screen.getByText("RBAC")).toBeTruthy();
  });

  it("closes the namespace picker when demo reset fires", async () => {
    responsiveState.isMobile = false;

    await renderTopBar();

    await act(async () => {
      window.dispatchEvent(new Event("kubeglass:open-namespace-picker"));
    });

    expect(await screen.findByRole("textbox", { name: /Search namespaces/i })).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new Event("kubeglass:demo-reset"));
    });

    expect(screen.queryByRole("textbox", { name: /Search namespaces/i })).toBeNull();
  });

  // "sh… -us-east-1" was the pill of prod, staging and dev alike.
  it("keeps as much of the cluster's name in the phone pill as tells it from the others", async () => {
    responsiveState.isMobile = true;
    const before = appStoreState.currentContext;
    appStoreState.currentContext = "shopkube-staging-us-east-1";
    hookState.contexts = [{ name: "shopkube-prod-us-east-1" }, { name: "shopkube-staging-us-east-1" }];
    await renderTopBar();
    const pill = document.querySelector<HTMLElement>('[data-full="shopkube-staging-us-east-1"]')!;
    expect(pill.lastElementChild).toHaveTextContent("-staging-us-east-1");
    hookState.contexts = [];
    appStoreState.currentContext = before;
  });

  // At 390 px an EKS ARN ran out of the pill as "a..-payments", over the Offline pill.
  it("shows a cloud context's cluster name in the pill, with the whole name in its label and tooltip", async () => {
    const before = appStoreState.currentContext;
    for (const isMobile of [true, false]) {
      responsiveState.isMobile = isMobile;
      for (const [context, short] of [
        ["arn:aws:eks:us-east-1:123456789012:cluster/prod-payments", "prod-payments"],
        ["gke_my-project-123_us-central1-a_web-cluster", "web-cluster"],
      ]) {
        appStoreState.currentContext = context!;
        hookState.contexts = [{ name: context! }, { name: "kind-dev" }];
        await renderTopBar();
        // The name starts with what the pill shows, then the whole name (WCAG 2.5.3).
        const pill = screen.getByRole("button", { name: new RegExp(`^${short!} \\(${context!.replace(/[/.]/g, "\\$&")}\\)(, production)?\\. Switch cluster$`) });
        expect(pill).toHaveTextContent(short!);
        expect(pill).not.toHaveTextContent("arn:aws");
        expect(pill.querySelector(`[title="${context}"]`)).not.toBeNull();
        cleanup();
      }
    }
    // Two clusters of one name in two regions keep their whole names apart.
    responsiveState.isMobile = false;
    appStoreState.currentContext = "arn:aws:eks:us-east-1:123456789012:cluster/prod";
    hookState.contexts = [{ name: "arn:aws:eks:us-east-1:123456789012:cluster/prod" }, { name: "arn:aws:eks:eu-west-1:123456789012:cluster/prod" }];
    await renderTopBar();
    expect(document.querySelector('[data-full="arn:aws:eks:us-east-1:123456789012:cluster/prod"]')).not.toBeNull();
    hookState.contexts = [];
    appStoreState.currentContext = before;
  });

  // The dot was red and pulsing for a slow cluster, while the status chip was amber "Slow".
  it("colors the pill's dot amber for a slow cluster, and names why the cluster can't be used", async () => {
    responsiveState.isMobile = false;
    hookState.health = { healthy: false, reason: "cluster", why: { reason: "slow" } };
    await renderTopBar();
    expect(screen.getByRole("status", { name: "Slow to answer" }).className).toMatch(/bg-status-warning/);
    cleanup();
    hookState.health = { healthy: false, reason: "cluster", why: { reason: "pluginMissing" } };
    await renderTopBar();
    expect(screen.getByRole("status", { name: "Plugin not installed" }).className).toMatch(/bg-status-error/);
    hookState.health = undefined;
  });

  // It was green "Connected" while the switcher said the credentials expired.
  it("says on the pill that a cluster that answers refused its credentials, in amber", async () => {
    responsiveState.isMobile = false;
    hookState.health = { healthy: true, why: { reason: "clientCertificateExpired", date: "2025-01-01T00:00:00Z" } };
    await renderTopBar();
    const dot = screen.getByRole("status", { name: /^Credentials expired on / });
    expect(dot.className).toMatch(/bg-status-warning/);
    expect(screen.getByRole("button", { name: /Credentials expired on/ })).toBeInTheDocument();
    hookState.health = undefined;
  });

  // It only picks a namespace: the palette and the cluster switcher may open over it.
  it("has a mobile namespace sheet that holds no change", async () => {
    responsiveState.isMobile = true;
    await renderTopBar();
    fireEvent.click(screen.getByRole("button", { name: /Namespace: default/i }));
    expect(screen.getByRole("dialog", { name: /Select a namespace/i })).toBeTruthy();
    expect(changeDialogOpen()).toBe(false);
  });

  it("closes the mobile namespace sheet when demo reset fires", async () => {
    responsiveState.isMobile = true;

    await renderTopBar();

    fireEvent.click(screen.getByRole("button", { name: /Namespace: default/i }));
    expect(screen.getByRole("dialog", { name: /Select a namespace/i })).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new Event("kubeglass:demo-reset"));
    });

    expect(screen.queryByRole("dialog", { name: /Select a namespace/i })).toBeNull();
  });

  it("opens the cluster switcher with Ctrl+Shift+K, but not over an open dialog", async () => {
    responsiveState.isMobile = false;
    await renderTopBar();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    await act(async () => { fireEvent.keyDown(window, { key: "K", ctrlKey: true, shiftKey: true }); });
    expect(screen.queryByText("FleetClusterSwitcher")).toBeNull();

    dialog.remove();
    await act(async () => { fireEvent.keyDown(window, { key: "K", ctrlKey: true, shiftKey: true }); });
    expect(screen.getByText("FleetClusterSwitcher")).toBeTruthy();
  });

  // The palette's ">cluster switcher" row shows the key; with the palette open it did nothing.
  it("opens the cluster switcher with Ctrl+Shift+K from the open palette, which closes", async () => {
    responsiveState.isMobile = false;
    appStoreState.setCommandPaletteOpen.mockReset();
    (appStoreState as { commandPaletteOpen?: boolean }).commandPaletteOpen = true;
    await renderTopBar();
    const palette = document.createElement("div");
    palette.setAttribute("role", "dialog");
    palette.setAttribute("aria-modal", "true");
    palette.setAttribute("data-holds-no-change", "");
    document.body.append(palette);
    await act(async () => { fireEvent.keyDown(window, { key: "K", ctrlKey: true, shiftKey: true }); });
    expect(screen.getByText("FleetClusterSwitcher")).toBeTruthy();
    expect(appStoreState.setCommandPaletteOpen).toHaveBeenCalledWith(false);
    palette.remove();
    (appStoreState as { commandPaletteOpen?: boolean }).commandPaletteOpen = false;
  });

  // Its keys took the palette's opened over it; ⌘⇧K closes the palette the same way.
  it("closes the cluster switcher when the palette opens", async () => {
    responsiveState.isMobile = false;
    await renderTopBar();
    await act(async () => { fireEvent.keyDown(window, { key: "K", ctrlKey: true, shiftKey: true }); });
    expect(screen.getByText("FleetClusterSwitcher")).toBeTruthy();
    (appStoreState as { commandPaletteOpen?: boolean }).commandPaletteOpen = true;
    // Any render of the bar sees the store's palette open; the user menu's button gives one.
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Account menu \(k\)/i })); });
    expect(screen.queryByText("FleetClusterSwitcher")).toBeNull();
    (appStoreState as { commandPaletteOpen?: boolean }).commandPaletteOpen = false;
  });

  it("closes the fleet switcher when demo reset fires", async () => {
    responsiveState.isMobile = false;

    await renderTopBar();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^prod-cluster, production\. Switch cluster/ }));
      await Promise.resolve();
    });

    expect(await screen.findByText("FleetClusterSwitcher")).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new Event("kubeglass:demo-reset"));
    });

    expect(screen.queryByText("FleetClusterSwitcher")).toBeNull();
  });

  it("closes the user menu when demo reset fires", async () => {
    responsiveState.isMobile = false;

    await renderTopBar();

    const userButton = screen.getByRole("button", { name: /Account menu \(k\)/i });
    fireEvent.click(userButton);
    expect(screen.getByText("UserMenu")).toBeTruthy();
    expect(userButton).toHaveAttribute("aria-expanded", "true");

    await act(async () => {
      window.dispatchEvent(new Event("kubeglass:demo-reset"));
    });

    expect(screen.queryByText("UserMenu")).toBeNull();
    expect(screen.getByRole("button", { name: /Account menu \(k\)/i })).toHaveAttribute("aria-expanded", "false");
  });

  it("closes global header panels when demo reset fires", async () => {
    responsiveState.isMobile = false;
    appStoreState.notificationsPanelOpen = true;

    await renderTopBar();

    await act(async () => {
      window.dispatchEvent(new Event("kubeglass:demo-reset"));
    });

    expect(appStoreState.setNotificationsPanelOpen).toHaveBeenCalledWith(false);
    expect(appStoreState.setCommandPaletteOpen).toHaveBeenCalledWith(false);
    expect(appStoreState.setShortcutsModalOpen).toHaveBeenCalledWith(false);
  });

  it("shows a skeleton, not a made-up name, until the cluster is known", async () => {
    responsiveState.isMobile = false;
    appStoreState.currentContext = "";
    await renderTopBar();
    expect(screen.getByRole("status", { name: "Loading the cluster" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Switch cluster/ })).toBeNull();
    appStoreState.currentContext = "prod-cluster";
  });

  it("collapses the mobile sidebar when demo reset fires", async () => {
    responsiveState.isMobile = true;
    appStoreState.sidebarOpen = true;

    await renderTopBar();

    await act(async () => {
      window.dispatchEvent(new Event("kubeglass:demo-reset"));
    });

    expect(appStoreState.setSidebarOpen).toHaveBeenCalledWith(false);
  });
});