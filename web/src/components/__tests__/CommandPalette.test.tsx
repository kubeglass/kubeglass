// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type * as Cmdk from "cmdk";
import { Box } from "lucide-react";
import { type ReactElement, useMemo } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mocks - must be declared before importing the component under test.

// Stub react-router - mutable per test
const navigateFn = vi.fn();
const locationState = { pathname: "/", search: "", hash: "", state: null, key: "default" };

/** The palette's "Suggested" group. */
function suggestedGroup(): HTMLElement {
  const heading = screen.getByText("Suggested");
  const group = heading.closest("[cmdk-group]");
  if (!(group instanceof HTMLElement)) throw new Error("no Suggested group");
  return group;
}
vi.mock("react-router", () => ({
  useNavigate: () => navigateFn,
  useLocation: () => locationState,
}));

type CmdkModule = typeof Cmdk;
// The row the palette hands cmdk as highlighted, render by render.
const cmdkValues: (string | undefined)[] = [];
vi.mock("cmdk", async (orig) => {
  const m = await orig<CmdkModule>();
  const { createElement, forwardRef } = await import("react");
  type Props = Parameters<typeof m.Command>[0];
  const Root = forwardRef<HTMLDivElement, Props>((props, ref) => {
    cmdkValues.push(props.value);
    return createElement(m.Command, { ...props, ref });
  });
  const { List, Item, Input, Group, Empty, Loading, Separator, Dialog } = m.Command;
  return { ...m, Command: Object.assign(Root, { List, Item, Input, Group, Empty, Loading, Separator, Dialog }) };
});

// Stub @tanstack/react-query
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({}),
  // Every query answers this; as cluster info it is a cluster with Argo CD, so GitOps shows.
  useQuery: () => ({ data: { ai_enabled: false, hasArgoCD: true }, isLoading: false }),
  useQueries: ({ combine }: { combine?: (results: unknown[]) => unknown }) => (combine ? combine([]) : []),
  keepPreviousData: undefined,
}));

// The search of every cluster: what each cluster answered, per test.
const clusterSearchState = {
  results: [] as Array<Record<string, unknown>>,
  clusters: [] as Array<{ cluster: string; pending: boolean; error?: string; searchedIn?: string[]; why?: { reason: string; date?: string } }>,
  searching: false,
};
const useClusterSearchMock = vi.fn((query: string, _clusters: readonly string[], enabled: boolean) => (
  enabled && query.length >= 2 ? clusterSearchState : { results: [], clusters: [], searching: false }
));
// The namespaces the palette asked each cluster to be searched in.
const clusterSearchAskedIn = { namespaces: {} as Readonly<Record<string, readonly string[]>> | undefined };
vi.mock("@/components/command-palette/useClusterSearch", async (orig) => ({
  ...(await orig<object>()),
  useClusterSearch: (query: string, clusters: readonly string[], enabled: boolean, namespaces?: Readonly<Record<string, readonly string[]>>) => {
    clusterSearchAskedIn.namespaces = namespaces;
    return useClusterSearchMock(query, clusters, enabled);
  },
}));

// Stub hooks - mutable per test
const hookState = {
  searchData: [] as unknown[],
  // POST /api/v1/search's meta: where kinds the user may not list across the cluster were searched, and those it couldn't.
  searchNamespaces: [] as string[],
  searchUnsearched: [] as string[],
  // How many matched, in all (undefined: as many as came) and of each kind.
  searchTotal: undefined as number | undefined,
  searchKinds: {} as Record<string, number>,
  // The namespaces the palette asked the search to look in.
  searchAskedIn: [] as readonly string[] | undefined,
  searchFetching: false,
  // The search's answer is the last query's, kept while the next one loads.
  searchPlaceholder: false,
  contexts: [] as unknown[],
  namespaces: [] as unknown[],
  apiResources: [] as unknown[],
  deployments: [] as unknown[],
  // GET /api/v1/contexts/problems, and whether the palette asked for it.
  clusterProblems: undefined as unknown[] | undefined,
  clusterProblemsAsked: false,
};
vi.mock("@/hooks/cluster/useProblems", async (orig) => ({
  ...(await orig<object>()),
  useClustersProblems: (enabled = true) => {
    if (enabled) hookState.clusterProblemsAsked = true;
    return { data: enabled ? hookState.clusterProblems : undefined, error: null };
  },
}));
const refetchContexts = vi.fn(() => Promise.resolve());
const useSearchMock = vi.fn((query: string) => ({
  data: { results: hookState.searchData, total: hookState.searchTotal ?? hookState.searchData.length, kinds: hookState.searchKinds, namespaces: hookState.searchNamespaces, unsearched: hookState.searchUnsearched },
  isFetching: hookState.searchFetching,
  isPlaceholderData: hookState.searchPlaceholder,
  query,
}));
vi.mock("@/hooks/kube-query", () => ({
  useSearch: (query: string, namespaces?: readonly string[]) => {
    hookState.searchAskedIn = namespaces;
    return useSearchMock(query);
  },
  useContexts: () => ({ data: hookState.contexts, refetch: refetchContexts }),
  useNamespaces: () => ({ data: hookState.namespaces }),
  useDeployments: () => ({ data: hookState.deployments }),
  useStatefulSets: () => ({ data: [] }),
  useDaemonSets: () => ({ data: [] }),
  useCronJobs: () => ({ data: [] }),
}));

// Stub stores - we control `commandPaletteOpen` via a mutable ref so each
// test can toggle it.
const paletteState = {
  open: false,
  setOpen: vi.fn(),
  theme: "dark" as string,
  currentContext: "default",
  currentNamespace: "default",
  allowedNamespacesByContext: {} as Record<string, string[]>,
  recentResources: [] as unknown[],
  cmdkHighlightMatches: false,
  cmdkKindBadges: false,
  commandPaletteInitialSearch: "",
  impersonation: null as unknown,
  setCurrentNamespace: vi.fn(),
};

vi.mock("@/stores/appStore", () => ({
  selectResolvedTheme: () => "dark",
  deriveRecentResources: (recentResources: Array<Record<string, unknown>>) =>
    recentResources
      .sort((left, right) => (((right.visitCount as number | undefined) ?? 1) - (((left.visitCount as number | undefined) ?? 1))) || (((right.visitedAt as number | undefined) ?? 0) - (((left.visitedAt as number | undefined) ?? 0))))
      .slice(0, 8)
      .map((resource) => ({
        ...resource,
        id: `${resource.kind as string}/${resource.namespace as string}/${resource.name as string}`,
      })),
  // getState for what reads the store outside React, such as the dates' clock.
  useAppStore: Object.assign((selector: (s: Record<string, unknown>) => unknown) => {
    const state: Record<string, unknown> = {
      commandPaletteOpen: paletteState.open,
      commandPaletteInitialSearch: paletteState.commandPaletteInitialSearch,
      setCommandPaletteOpen: paletteState.setOpen,
      toggleSidebar: vi.fn(),
      theme: paletteState.theme,
      setTheme: vi.fn(),
      setShortcutsModalOpen: vi.fn(),
      recentResources: paletteState.recentResources,
      clearRecentResources: vi.fn(),
      setNotificationsPanelOpen: vi.fn(),
      clearPortForwards: vi.fn(),
      activePortForwards: [],
      currentContext: paletteState.currentContext,
      currentNamespace: paletteState.currentNamespace,
      allowedNamespacesByContext: paletteState.allowedNamespacesByContext,
      setCurrentNamespace: paletteState.setCurrentNamespace,
      cmdkHighlightMatches: paletteState.cmdkHighlightMatches,
      cmdkKindBadges: paletteState.cmdkKindBadges,
      impersonation: paletteState.impersonation,
      setImpersonation: vi.fn(),
    };
    return selector(state);
  }, { getState: () => ({ timeFormat: "24h" }) }),
}));

vi.mock("@/stores/terminalStore", () => ({
  useTerminalStore: (selector: (s: Record<string, unknown>) => unknown) => {
    const state: Record<string, unknown> = {
      addSession: vi.fn(),
      clearAllSessions: vi.fn(),
      setPanelOpen: vi.fn(),
    };
    return selector(state);
  },
}));

const dockTabs = vi.hoisted(() => ({ closeAllDockTabs: vi.fn(async () => {}) }));
vi.mock("@/components/terminal/dockTabs", () => dockTabs);

vi.mock("@/components/notifications/Toast", () => ({
  kubeToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), apiError: vi.fn() },
}));

vi.mock("@/lib/context", () => ({
  switchContext: vi.fn(),
}));

// The built-in kinds, as before discovery answers, unless a test sets groups.
const registryState = { groups: undefined as unknown };
vi.mock("@/kinds/useKindRegistry", async () => {
  const { buildRegistry } = await import("@/kinds/registry");
  return { useKindRegistry: () => buildRegistry(registryState.groups as never) };
});

// Now import the component after all mocks are set up
import { OPEN_CLUSTER_SWITCHER_EVENT } from "@/lib/app-events";
import { switchContext } from "@/lib/context";
import { formatDateTime } from "@/lib/date-format";
import { usePageCommand } from "@/lib/page-commands";
import { useFleetStore } from "@/stores/fleetStore";

import { CommandPalette } from "../command-palette/CommandPalette";
import { paletteHandoff, PaletteLoading } from "../command-palette/PaletteLoading";

// Helpers

beforeEach(() => {
  paletteState.open = false;
  paletteState.setOpen = vi.fn((v: boolean) => {
    paletteState.open = v;
  });
  paletteState.theme = "dark";
  paletteState.currentContext = "default";
  paletteState.currentNamespace = "default";
  paletteState.recentResources = [];
  paletteState.cmdkHighlightMatches = false;
  paletteState.cmdkKindBadges = false;
  paletteState.commandPaletteInitialSearch = "";
  paletteState.impersonation = null;
  paletteState.setCurrentNamespace = vi.fn();
  vi.mocked(switchContext).mockReset().mockResolvedValue(true);
  useFleetStore.setState({ recentClusters: [], previousNamespaces: {} });

  hookState.searchData = [];
  hookState.clusterProblems = undefined;
  hookState.clusterProblemsAsked = false;
  hookState.searchNamespaces = [];
  hookState.searchUnsearched = [];
  hookState.searchTotal = undefined;
  hookState.searchKinds = {};
  hookState.searchAskedIn = undefined;
  paletteState.allowedNamespacesByContext = {};
  hookState.searchFetching = false;
  hookState.searchPlaceholder = false;
  hookState.contexts = [];
  refetchContexts.mockClear();
  hookState.apiResources = [];
  hookState.namespaces = [];
  useSearchMock.mockClear();
  clusterSearchState.results = [];
  clusterSearchState.clusters = [];
  clusterSearchState.searching = false;
  useClusterSearchMock.mockClear();

  locationState.pathname = "/";
  locationState.search = "";

  navigateFn.mockReset();
});

// Tests

describe("CommandPalette", () => {
  it("does not render when closed", () => {
    paletteState.open = false;
    const { container } = render(<CommandPalette />);
    // The palette returns null when not open
    expect(container.innerHTML).toBe("");
  });

  it("renders when open", () => {
    paletteState.open = true;
    render(<CommandPalette />);
    expect(screen.getByRole("dialog")).toBeTruthy();
    // It holds no change, so the cluster switcher's key goes through it.
    expect(screen.getByRole("dialog")).toHaveAttribute("data-holds-no-change");
  });

  it("provides hidden usage instructions for assistive technology", () => {
    paletteState.open = true;
    render(<CommandPalette />);

    expect(screen.getByText(/Search resources and actions/i)).toBeTruthy();
    expect(screen.getByRole("combobox").getAttribute("aria-describedby")).toBeTruthy();
  });

  it("announces namespace mode result counts", async () => {
    paletteState.open = true;
    hookState.namespaces = [{ metadata: { name: "kube-system" } }];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "#" } });

    await waitFor(() => {
      expect(screen.getByText("Namespace mode. 2 results.")).toBeTruthy();
    });
  });

  it("filters commands by search query", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    // The input is auto-focused. Type a search term that should match an
    // action (e.g. "Terminal")
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "Terminal" } });

    // "Open a terminal" action should be visible
    await waitFor(() => {
      expect(screen.getByText("Open a terminal")).toBeTruthy();
    });
  });

  it("suggests where to look next from the overview", async () => {
    paletteState.open = true;
    locationState.pathname = "/";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(within(suggestedGroup()).getByText("Timeline")).toBeTruthy();
      expect(within(suggestedGroup()).getByText("Restarts")).toBeTruthy();
    });
  });

  it("shows resource-detail investigation suggestions", async () => {
    paletteState.open = true;
    locationState.pathname = "/resources/pods/payments/checkout-api-123";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(screen.getByText("Diagnose checkout-api-123")).toBeTruthy();
      expect(screen.getByText("Events for checkout-api-123")).toBeTruthy();
    });
  });

  it("Escape closes the palette (overlay click)", () => {
    paletteState.open = true;
    render(<CommandPalette />);

    // The backdrop overlay is the mechanism that calls setOpen(false)
    // when clicked. (cmdk handles Escape internally.)
    const dialog = screen.getByRole("dialog");
    // The overlay is the first child of the dialog wrapper
    const overlay = dialog.querySelector(".absolute.inset-0");
    expect(overlay).toBeTruthy();
    fireEvent.click(overlay!);

    expect(paletteState.setOpen).toHaveBeenCalledWith(false);
  });

  // Opened from the search button, the palette left the focus on the page
  // when it closed: it saved the focus after its input had taken it.
  it("gives the focus back to the button that opened it", () => {
    const button = document.createElement("button");
    button.textContent = "Search";
    document.body.appendChild(button);
    button.focus();
    // The store here isn't one components subscribe to: a prop the memo sees renders the palette again.
    const Palette = CommandPalette as unknown as (p: { tick: number }) => ReactElement;
    paletteState.open = false;
    const { rerender } = render(<Palette tick={0} />);
    paletteState.open = true;
    rerender(<Palette tick={1} />);
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
    paletteState.open = false;
    rerender(<Palette tick={2} />);
    expect(button).toHaveFocus();
    button.remove();
  });

  // Mounted already open, its code loaded before the app had drawn it closed:
  // no loading box stood in, so nothing was handed over.
  it("gives the focus back to the opener when it first mounts already open, with nothing handed over", () => {
    const button = document.createElement("button");
    button.textContent = "Search";
    document.body.appendChild(button);
    button.focus();
    paletteHandoff.set(null);
    const Palette = CommandPalette as unknown as (p: { tick: number }) => ReactElement;
    paletteState.open = true;
    const { rerender } = render(<Palette tick={0} />);
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
    paletteState.open = false;
    rerender(<Palette tick={1} />);
    expect(button).toHaveFocus();
    button.remove();
  });

  // Esc in the loading box as the palette's code arrived: React drew the palette,
  // closed, in place of the box in the render Esc started, so the box never ran
  // what gives the focus back, and it went to the page (e2e focus-return.spec.ts,
  // "the palette, from the search button", failed 3 of 24 runs under load).
  it("gives the focus back to the opener when Esc closed the loading box in the render that put the palette in its place", () => {
    const button = document.createElement("button");
    button.textContent = "Search";
    document.body.appendChild(button);
    button.focus();
    paletteHandoff.set(null);
    const Overlay = ({ loaded }: { loaded: boolean }) => (loaded ? <CommandPalette /> : <PaletteLoading />);
    paletteState.open = true;
    const { rerender } = render(<Overlay loaded={false} />);
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
    paletteState.open = false;
    rerender(<Overlay loaded />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(button).toHaveFocus();
    // Nothing is left over for the next opening.
    expect(paletteHandoff.get()).toBeNull();
    button.remove();
  });

  // On the first ⌘K the palette's code may still be loading: a box from the
  // main bundle (PaletteLoading) takes the keys meanwhile and hands them over.
  it("starts from what was typed while its code loaded, with the caret at the end, and gives the focus back to the opener", () => {
    const button = document.createElement("button");
    button.textContent = "Search";
    document.body.appendChild(button);
    paletteHandoff.set({ text: "nodes", opener: button });
    const Palette = CommandPalette as unknown as (p: { tick: number }) => ReactElement;
    paletteState.open = true;
    const { rerender } = render(<Palette tick={0} />);
    const input = screen.getByRole("combobox");
    expect(input).toHaveValue("nodes");
    expect(input).toHaveFocus();
    expect((input as HTMLInputElement).selectionStart).toBe(5);
    // Handed over once: the next opening starts afresh.
    expect(paletteHandoff.get()).toBeNull();
    paletteState.open = false;
    rerender(<Palette tick={1} />);
    expect(button).toHaveFocus();
    button.remove();
  });

  // A key typed as the palette takes over reaches the box after the palette's
  // first render read the handoff, and before its commit: 4 of 138 cold loads
  // lost one ("node"). React then puts the box's own value back to "node", as
  // that key's render of the box is dropped; the box's handoff has "nodes".
  it("takes the text the box handed over last, a key after its first render included", () => {
    function KeyAfterPaletteRendered() {
      paletteHandoff.set({ text: "nodes", opener: null });
      return null;
    }
    paletteHandoff.set({ text: "node", opener: null });
    paletteState.open = true;
    render(<><CommandPalette /><KeyAfterPaletteRendered /></>);
    const input = screen.getByRole("combobox");
    expect(input).toHaveValue("nodes");
    expect((input as HTMLInputElement).selectionStart).toBe(5);
    expect(paletteHandoff.get()).toBeNull();
  });

  it("Enter key executes selected command", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    // Type "Overview" to filter to navigation item
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "Overview" } });

    await waitFor(() => {
      expect(screen.getAllByText("Overview").length).toBeGreaterThan(0);
    });

    // Press Enter to select the first (and likely only matching) item
    fireEvent.keyDown(input, { key: "Enter" });

    // The palette should close after selection
    await waitFor(() => {
      expect(paletteState.setOpen).toHaveBeenCalledWith(false);
    });
  });

  it("keyboard navigation (arrow keys) changes selected item", async () => {
    paletteState.open = true;
    const { container } = render(<CommandPalette />);

    const input = screen.getByRole("combobox");

    // cmdk marks the currently selected item with data-selected="true"
    const getSelected = () =>
      container.querySelector('[data-selected="true"]');

    // There should be an initially selected item
    await waitFor(() => {
      expect(getSelected()).toBeTruthy();
    });

    const firstSelected = getSelected()?.textContent;

    // Press ArrowDown to move to next item
    fireEvent.keyDown(input, { key: "ArrowDown" });

    await waitFor(() => {
      const current = getSelected();
      expect(current).toBeTruthy();
      // The selected item should have changed
      expect(current?.textContent).not.toBe(firstSelected);
    });
  });

  it("colon prefix (:) shows resource kind shortcuts", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ":dep" } });

    // One row per kind, with the shortest name that starts with what was typed.
    await waitFor(() => {
      expect(screen.getByText(":deploy")).toBeTruthy();
    });
    expect(screen.getByText("Deployments")).toBeTruthy();
    expect(screen.queryByText(":deployments")).toBeNull();
  });

  it("greater-than prefix (>) shows internal commands", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ">sidebar" } });

    await waitFor(() => {
      expect(screen.getAllByText(/sidebar/i).length).toBeGreaterThan(0);
    });
  });

  it("opens the global create-resource workflow from command results", async () => {
    paletteState.open = true;
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "Create a resource" } });

    await waitFor(() => {
      expect(screen.getByText("Create a resource")).toBeTruthy();
    });

    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "kubeglass:create-resource" }));
    });

    dispatchSpy.mockRestore();
  });

  it("@ prefix shows context switcher", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "@" } });

    // Should show context-related heading or items  
    await waitFor(() => {
      const h = screen.queryByText(/Contexts/i);
      // Even if no contexts available, the group heading is rendered
      expect(h).toBeTruthy();
    });
  });

  // A context added with kubectl, kind or a cloud CLI showed in @ only
  // after the list went stale (30 s, or the 2 min poll). k9s's :ctx reads the
  // kubeconfig as it opens; @ asks the server again, which reads the file.
  it("@ asks for the contexts again, so one added a moment ago shows", async () => {
    paletteState.open = true;
    render(<CommandPalette />);
    expect(refetchContexts).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "@" } });
    await waitFor(() => expect(refetchContexts).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "@ki" } });
    expect(refetchContexts).toHaveBeenCalledTimes(1);
  });

  it("# prefix shows namespace switcher", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "#" } });

    await waitFor(() => {
      // The "all" namespace is always prepended
      expect(screen.getAllByText(/all|namespace/i).length).toBeGreaterThan(0);
    });
  });

  it("shows navigation items when no search text", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    await waitFor(() => {
      // Navigation section should show Overview
      expect(screen.getAllByText("Overview").length).toBeGreaterThan(0);
    });
  });

  it("navigates to a page on selection", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "Deployments" } });

    await waitFor(() => {
      expect(screen.getAllByText("Deployments").length).toBeGreaterThan(0);
    });

    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(navigateFn.mock.calls).toEqual([["/resources/deployments"]]);
    });
  });

  it("puts resources before pages that only contain the words, and doesn't match scattered letters", async () => {
    paletteState.open = true;
    hookState.searchData = [
      { name: "crashy", kind: "Deployment", group: "apps", version: "v1", namespace: "shop", summary: { tone: "error", state: "Degraded", problem: "CrashLoop" } },
    ];
    render(<CommandPalette />);

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "crash" } });
    await waitFor(() => {
      expect(screen.getByText("crashy")).toBeTruthy();
    });
    // "Chart catalog" has c-r-a-s-h in order but no word starting with "crash".
    expect(screen.queryByText("Chart catalog")).toBeNull();
    // Once the search settles, the resource is the first choice.
    await waitFor(() => {
      const options = screen.getAllByRole("option").filter((o) => o.getAttribute("aria-disabled") !== "true");
      expect(options[0]).toHaveTextContent("crashy");
      expect(options[0]).toHaveTextContent("Crash-looping");
    });
  });

  it("lists the namespace in view first among objects that match as well", async () => {
    paletteState.open = true;
    paletteState.currentNamespace = "kg-games";
    hookState.searchData = [
      { name: "web", kind: "Deployment", group: "apps", version: "v1", namespace: "kg-audit-test", summary: { tone: "ok", state: "Available" } },
      { name: "web", kind: "Deployment", group: "apps", version: "v1", namespace: "kg-games", summary: { tone: "ok", state: "Available" } },
    ];
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "web" } });
    await waitFor(() => {
      const objects = screen.getAllByRole("option").filter((o) => o.textContent?.includes("Deployment ·"));
      expect(objects.map((o) => o.textContent)).toEqual([expect.stringContaining("kg-games"), expect.stringContaining("kg-audit-test")]);
    });
  });

  it("shows action items", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "Toggle" } });

    await waitFor(() => {
      // Should find some "Toggle" action items (sidebar, theme, etc.)
      expect(screen.getAllByText(/toggle/i).length).toBeGreaterThan(0);
    });
  });

  it("shows hint when search is exactly 1 character", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "a" } });

    await waitFor(() => {
      expect(screen.getAllByText(/type.*more/i).length).toBeGreaterThan(0);
    });
  });

  it("shows no-results when search has no matches", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "zzzzzzzzxyzqwerty" } });

    await waitFor(() => {
      expect(screen.getByText("No results.")).toBeTruthy();
    });
  });

  it("debounces backend search while input is still settling", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "pods" } });

    expect(useSearchMock).toHaveBeenLastCalledWith("");

    await waitFor(() => {
      expect(useSearchMock).toHaveBeenLastCalledWith("pods");
    });
  });

  it("@ prefix renders context items from hook data", async () => {
    paletteState.open = true;
    hookState.contexts = ["prod-cluster", "staging-cluster", "default"];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "@" } });

    await waitFor(() => {
      expect(screen.getByText("prod-cluster")).toBeTruthy();
      expect(screen.getByText("staging-cluster")).toBeTruthy();
    });
  });

  it("@ prefix marks current context with ● indicator", async () => {
    paletteState.open = true;
    paletteState.currentContext = "prod-cluster";
    hookState.contexts = ["prod-cluster", "staging-cluster"];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "@" } });

    await waitFor(() => {
      expect(screen.getByText(/current context/i)).toBeTruthy();
    });
  });

  // The switcher said a context's plugin isn't installed; @ only offered to switch to it.
  it("@ says each context's state, as the cluster switcher does", async () => {
    paletteState.open = true;
    paletteState.currentContext = "prod";
    hookState.contexts = [{ name: "prod" }, { name: "gke" }, { name: "slow" }];
    hookState.clusterProblems = [
      { context: "prod", reachable: true, counts: { error: 2, warn: 0 }, problems: [] },
      { context: "gke", reachable: false, error: "x", why: { reason: "pluginMissing", program: "gke-gcloud-auth-plugin" }, counts: { error: 0, warn: 0 }, problems: [] },
      { context: "slow", reachable: false, error: "x", why: { reason: "slow" }, counts: { error: 0, warn: 0 }, problems: [] },
    ];
    render(<CommandPalette />);
    expect(hookState.clusterProblemsAsked).toBe(false);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "@" } });
    await waitFor(() => {
      expect(screen.getByText("2 errors · Current context")).toBeTruthy();
      expect(screen.getByText("Plugin not installed · Switch to this context")).toBeTruthy();
      expect(screen.getByText("Slow to answer · Switch to this context")).toBeTruthy();
    });
  });

  it("@ prefix sorts current context first", async () => {
    paletteState.open = true;
    paletteState.currentContext = "zzz-cluster";
    hookState.contexts = ["aaa-cluster", "zzz-cluster"];
    const { container } = render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "@" } });

    await waitFor(() => {
      const items = container.querySelectorAll("[cmdk-item]");
      expect(items.length).toBeGreaterThanOrEqual(2);
      // Current context should be first
      expect(items[0]?.textContent).toContain("zzz-cluster");
    });
  });

  it("@ prefix filters contexts by query", async () => {
    paletteState.open = true;
    hookState.contexts = ["prod", "staging", "dev"];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "@prod" } });

    await waitFor(() => {
      expect(screen.getByText("prod")).toBeTruthy();
      expect(screen.queryByText("staging")).toBeNull();
    });
  });

  it("@ prefix handles object contexts with name property", async () => {
    paletteState.open = true;
    hookState.contexts = [{ name: "obj-context" }, "string-context"];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "@" } });

    await waitFor(() => {
      expect(screen.getByText("obj-context")).toBeTruthy();
      expect(screen.getByText("string-context")).toBeTruthy();
    });
  });

  it("@ prefix handles null/undefined contexts gracefully", async () => {
    paletteState.open = true;
    hookState.contexts = null as unknown as unknown[];
    const { container } = render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "@" } });

    // Should not crash - no context items rendered (only empty group)
    await waitFor(() => {
      const items = container.querySelectorAll("[cmdk-item]");
      expect(items.length).toBe(0);
    });
  });

  it("# prefix renders namespace items with 'all' always present", async () => {
    paletteState.open = true;
    hookState.namespaces = [
      { metadata: { name: "kube-system" } },
      { metadata: { name: "default" } },
    ];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "#" } });

    await waitFor(() => {
      // "all" is always prepended
      expect(screen.getByText("all")).toBeTruthy();
      expect(screen.getByText("kube-system")).toBeTruthy();
    });
  });

  it("# prefix marks current namespace as active", async () => {
    paletteState.open = true;
    paletteState.currentNamespace = "all";
    hookState.namespaces = [{ metadata: { name: "default" } }];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "#" } });

    await waitFor(() => {
      expect(screen.getByText(/current namespace/i)).toBeTruthy();
    });
  });

  it("# prefix filters namespaces out missing metadata names", async () => {
    paletteState.open = true;
    hookState.namespaces = [
      { metadata: { name: "valid-ns" } },
      { metadata: {} },          // no name
      { metadata: { name: "" } }, // empty name
    ];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "#" } });

    await waitFor(() => {
      expect(screen.getByText("valid-ns")).toBeTruthy();
    });
  });

  it("# prefix handles undefined namespaces", async () => {
    paletteState.open = true;
    hookState.namespaces = null as unknown as unknown[];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "#" } });

    // Should show "all" item but no others
    await waitFor(() => {
      expect(screen.getByText("all")).toBeTruthy();
    });
  });

  describe("every cluster", () => {
    const twoClusters = () => {
      hookState.contexts = [{ name: "default" }, { name: "prod-eu" }, { name: "aks-corp" }];
      clusterSearchState.results = [
        { name: "web-eu", kind: "Pod", namespace: "shop", status: "Running", score: 1, cluster: "prod-eu" },
        { name: "web-here", kind: "Pod", namespace: "shop", status: "Running", score: 1, cluster: "default" },
      ];
      clusterSearchState.clusters = [
        { cluster: "default", pending: false },
        { cluster: "prod-eu", pending: false },
        { cluster: "aks-corp", pending: false, error: "not signed in yet" },
      ];
    };

    // While the typing rests, every cluster's answer is the earlier word's.
    it("shows every cluster's earlier answer, while the typing rests, only where names match what is typed", async () => {
      paletteState.open = true;
      twoClusters();
      clusterSearchState.results = [
        { name: "apex-batch", kind: "Pod", namespace: "shop", status: "Running", score: 1, cluster: "prod-eu" },
        { name: "api-eu", kind: "Pod", namespace: "shop", status: "Running", score: 1, cluster: "prod-eu" },
      ];
      render(<CommandPalette />);
      const input = screen.getByRole("combobox");
      fireEvent.keyDown(input, { key: "Tab" });
      fireEvent.change(input, { target: { value: "ap" } });
      await waitFor(() => expect(useClusterSearchMock).toHaveBeenLastCalledWith("ap", ["default", "prod-eu", "aks-corp"], true));
      expect(screen.getByText("apex-batch")).toBeInTheDocument();
      fireEvent.change(input, { target: { value: "api" } });
      expect(screen.getByText("api-eu")).toBeInTheDocument();
      expect(screen.queryByText("apex-batch")).toBeNull();
      // The clusters' answer for "api" (apex-batch by a label, say) shows as it came.
      await waitFor(() => expect(useClusterSearchMock).toHaveBeenLastCalledWith("api", ["default", "prod-eu", "aks-corp"], true));
      expect(screen.getByText("apex-batch")).toBeInTheDocument();
    });

    it("Tab in the box searches every cluster, and each result names its cluster", async () => {
      paletteState.open = true;
      twoClusters();
      render(<CommandPalette />);
      const input = screen.getByRole("combobox");
      const chip = screen.getByRole("button", { name: "This cluster" });
      expect(chip).toHaveAttribute("aria-pressed", "false");

      fireEvent.change(input, { target: { value: "web" } });
      fireEvent.keyDown(input, { key: "Tab" });
      expect(screen.getByRole("button", { name: "All clusters" })).toHaveAttribute("aria-pressed", "true");
      await waitFor(() => expect(screen.getByText("web-eu")).toBeTruthy());
      expect(useClusterSearchMock).toHaveBeenLastCalledWith("web", ["default", "prod-eu", "aks-corp"], true);
      // The current cluster's search isn't asked meanwhile.
      expect(useSearchMock).toHaveBeenLastCalledWith("");
      const row = screen.getByText("web-eu").closest("[cmdk-item]") as HTMLElement;
      expect(row).toHaveTextContent("prod-eu");
      expect(screen.getByText("Resources in all 3 clusters")).toBeTruthy();
      // A cluster that wasn't searched says why, and can't be picked.
      const note = screen.getByText("Not searched: not signed in yet").closest("[cmdk-item]") as HTMLElement;
      expect(note).toHaveAttribute("aria-disabled", "true");
      expect(note).toHaveTextContent("aks-corp");

      // Tab again: this cluster only.
      fireEvent.keyDown(input, { key: "Tab" });
      expect(screen.getByRole("button", { name: "This cluster" })).toHaveAttribute("aria-pressed", "false");
      expect(useClusterSearchMock).toHaveBeenLastCalledWith("web", ["default", "prod-eu", "aks-corp"], false);
    });

    it("opens a result on another cluster after switching to it, and the current one's at once", async () => {
      paletteState.open = true;
      twoClusters();
      render(<CommandPalette />);
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "web" } });
      fireEvent.keyDown(input, { key: "Tab" });
      await waitFor(() => expect(screen.getByText("web-eu")).toBeTruthy());

      fireEvent.click(screen.getByText("web-eu"));
      expect(switchContext).toHaveBeenCalledWith("prod-eu", expect.anything());
      await waitFor(() => expect(navigateFn).toHaveBeenCalledWith("/resources/pods/shop/web-eu"));
    });

    it("stays where it is when the switch to another cluster's result is turned down (unsaved edits kept)", async () => {
      vi.mocked(switchContext).mockResolvedValue(false);
      paletteState.open = true;
      twoClusters();
      render(<CommandPalette />);
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "web" } });
      fireEvent.keyDown(input, { key: "Tab" });
      await waitFor(() => expect(screen.getByText("web-eu")).toBeTruthy());
      fireEvent.click(screen.getByText("web-eu"));
      await waitFor(() => expect(switchContext).toHaveBeenCalledWith("prod-eu", expect.anything()));
      await Promise.resolve();
      expect(navigateFn).not.toHaveBeenCalled();
    });

    // A namespace-scoped identity got "Not searched" for the cluster in view, whose pods
    // the search of that one cluster had just found in its allowed namespaces.
    it("searches each cluster in its allowed namespaces, and says where it looked", async () => {
      paletteState.open = true;
      twoClusters();
      paletteState.allowedNamespacesByContext = { default: ["kg-jobs", "kg-labs"], "prod-eu": ["shop"] };
      clusterSearchState.clusters[1] = { cluster: "prod-eu", pending: false, searchedIn: ["shop"] };
      render(<CommandPalette />);
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "web" } });
      fireEvent.keyDown(input, { key: "Tab" });
      await waitFor(() => expect(screen.getByText("web-eu")).toBeTruthy());
      expect(clusterSearchAskedIn.namespaces).toEqual({ default: ["kg-jobs", "kg-labs"], "prod-eu": ["shop"] });
      expect(screen.getByText("On prod-eu, searched in shop.")).toBeInTheDocument();
    });

    // A green dot, the cluster's color, beside "test-no-answer · Not searched: the cluster
    // didn't answer" read as healthy: the switcher and the top bar use the dot for health.
    it("marks a cluster it couldn't search with a warning dot, not the cluster's color", async () => {
      paletteState.open = true;
      twoClusters();
      render(<CommandPalette />);
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "web" } });
      fireEvent.keyDown(input, { key: "Tab" });
      const note = (await screen.findByText("Not searched: not signed in yet")).closest("[cmdk-item]") as HTMLElement;
      expect(note.querySelector(".bg-status-warning")).toBeTruthy();
      // No dot in the cluster's own color.
      expect(note.querySelector("[style*='background']")).toBeNull();
      expect(note).toHaveTextContent("aks-corp");
    });

    it("says how many clusters are still searching", async () => {
      paletteState.open = true;
      twoClusters();
      clusterSearchState.clusters[1] = { cluster: "prod-eu", pending: true };
      render(<CommandPalette />);
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "web" } });
      fireEvent.click(screen.getByRole("button", { name: "This cluster" }));
      await waitFor(() => expect(screen.getByText("Still searching 1 cluster…")).toBeTruthy());
    });

    it("says in plain words that a token signed in for one cluster can't search the others", async () => {
      paletteState.open = true;
      twoClusters();
      clusterSearchState.clusters[1] = { cluster: "prod-eu", pending: false, error: "the token you signed in with is for another cluster" };
      render(<CommandPalette />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "web" } });
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Tab" });
      await waitFor(() => expect(screen.getByText("Not searched: your sign-in token is for another cluster")).toBeTruthy());
    });

    // It said these in the server's English, and a dial that ran out of time was "too slow".
    it("says why a cluster wasn't searched as the cluster switcher does, with an expired certificate's date", async () => {
      paletteState.open = true;
      twoClusters();
      clusterSearchState.clusters[1] = { cluster: "prod-eu", pending: false, error: "the client certificate expired on 2025-01-01T00:00:00Z", why: { reason: "clientCertificateExpired", date: "2025-01-01T00:00:00Z" } };
      render(<CommandPalette />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "web" } });
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Tab" });
      await waitFor(() => expect(screen.getByText(`Not searched: Credentials expired on ${formatDateTime("2025-01-01T00:00:00Z")}`)).toBeTruthy());
    });

    it("has no scope to pick with one cluster, and Tab is left alone", async () => {
      paletteState.open = true;
      hookState.contexts = [{ name: "default" }];
      render(<CommandPalette />);
      const input = screen.getByRole("combobox");
      expect(screen.queryByRole("button", { name: /This cluster/ })).toBeNull();
      fireEvent.change(input, { target: { value: "web" } });
      fireEvent.keyDown(input, { key: "Tab" });
      await waitFor(() => expect(useSearchMock).toHaveBeenLastCalledWith("web"));
      expect(useClusterSearchMock).toHaveBeenLastCalledWith("web", ["default"], false);
    });
  });

  it("shows resource items when search has 2+ chars with results", async () => {
    paletteState.open = true;
    hookState.searchData = [
      { name: "my-pod", kind: "Pod", namespace: "default", status: "Running" },
    ];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "my-pod" } });

    await waitFor(() => {
      expect(screen.getByText("my-pod")).toBeTruthy();
      expect(screen.getByText(/Pod.*default/)).toBeTruthy();
    });
  });

  // A user who may list objects only in some namespaces found none: the
  // search skipped every kind they may not list across the cluster.
  it("asks the search to look in the allowed namespaces, and says where it looked", async () => {
    paletteState.open = true;
    paletteState.allowedNamespacesByContext = { default: ["team-a", "team-b"] };
    hookState.searchData = [{ name: "web", kind: "Deployment", namespace: "team-a", status: "Running" }];
    hookState.searchNamespaces = ["team-a"];
    hookState.searchUnsearched = ["Node", "Namespace"];
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "web" } });
    await waitFor(() => expect(useSearchMock).toHaveBeenLastCalledWith("web"));
    expect(hookState.searchAskedIn).toEqual(["team-a", "team-b"]);
    expect(await screen.findByText("Kinds you may not list in every namespace were searched in team-a. Not searched, as you may not list them here: Node, Namespace.")).toBeInTheDocument();
  });

  // Searching every namespace the user may list could mean all of a cluster's: the note says how to have them searched.
  it("says to set allowed namespaces when kinds that live in namespaces weren't searched", async () => {
    paletteState.open = true;
    paletteState.currentNamespace = "all";
    hookState.searchUnsearched = ["Deployment", "Node"];
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "web" } });
    await waitFor(() => expect(useSearchMock).toHaveBeenLastCalledWith("web"));
    expect(hookState.searchAskedIn).toEqual([]);
    expect(await screen.findByText(/Not searched, as you may not list them here: Deployment, Node\. To search them in the namespaces you work in, add those under Settings › Clusters › Allowed namespaces\./)).toBeInTheDocument();
  });

  // "billing" matched 140 objects and the palette listed the first 50 without a
  // word: someone after a billing ConfigMap read its absence as "there is none".
  it("says when it shows only some of what matched, and how to find a kind among the rest", async () => {
    paletteState.open = true;
    hookState.searchData = [
      { name: "billing-api", kind: "Deployment", group: "apps", version: "v1", namespace: "billing", score: 0.9 },
      { name: "billing-config-1", kind: "ConfigMap", version: "v1", namespace: "billing", score: 0.9 },
    ];
    hookState.searchTotal = 140;
    hookState.searchKinds = { Deployment: 20, ConfigMap: 100, Secret: 20 };
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "billing" } });
    // 100 ConfigMaps don't fit in an answer, 20 Secrets do: adding secret shows them all.
    const note = "2 of 140 matches shown. Type more, or add a kind, as in “billing secret”.";
    expect(await screen.findByText(note)).toBeInTheDocument();
    // Screen readers hear it with the count.
    expect(screen.getAllByRole("status").some((el) => el.textContent?.includes(note))).toBe(true);
  });

  // The note came last, under the pages and the actions, where someone after a
  // billing ConfigMap met it only after scrolling past everything.
  it("puts the note right under the objects it is about", async () => {
    paletteState.open = true;
    hookState.searchData = [
      { name: "terminal-api", kind: "Deployment", group: "apps", version: "v1", namespace: "shop", score: 0.9 },
      { name: "terminal-db", kind: "StatefulSet", group: "apps", version: "v1", namespace: "shop", score: 0.9 },
    ];
    hookState.searchTotal = 60;
    hookState.searchKinds = { Deployment: 30, StatefulSet: 30 };
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "terminal" } });
    const note = await screen.findByText(/^2 of 60 matches shown/);
    const lastObject = screen.getByText("terminal-db");
    const actions = screen.getByText("Actions");
    expect(lastObject.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(note.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // Under 50 objects the note was 2,928 px down a 360 px list, so the list
  // looked complete: the count is in the heading over the objects too.
  it("puts the count in the Resources heading, over the objects", async () => {
    paletteState.open = true;
    hookState.searchData = [
      { name: "terminal-api", kind: "Deployment", group: "apps", version: "v1", namespace: "shop", score: 0.9 },
      { name: "terminal-db", kind: "StatefulSet", group: "apps", version: "v1", namespace: "shop", score: 0.9 },
    ];
    hookState.searchTotal = 60;
    hookState.searchKinds = { Deployment: 30, StatefulSet: 30 };
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "terminal" } });
    const heading = await screen.findByText("Resources · 2 of 60");
    expect(heading.compareDocumentPosition(screen.getByText("terminal-api")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The hint stays under the objects, and is still heard.
    expect(screen.getByText(/^2 of 60 matches shown/)).toBeInTheDocument();
    expect(screen.getAllByRole("status").some((el) => el.textContent?.includes("2 of 60 matches shown"))).toBe(true);
  });

  // While "terminal-d" settled, the heading still said "2 of 60" from "terminal"'s answer.
  it("says no count while the matches shown are an earlier search's", async () => {
    paletteState.open = true;
    hookState.searchData = [
      { name: "terminal-api", kind: "Deployment", group: "apps", version: "v1", namespace: "shop", score: 0.9 },
      { name: "terminal-db", kind: "StatefulSet", group: "apps", version: "v1", namespace: "shop", score: 0.9 },
    ];
    hookState.searchTotal = 60;
    hookState.searchKinds = { Deployment: 30, StatefulSet: 30 };
    const Palette = CommandPalette as unknown as (p: { tick: number }) => ReactElement;
    const { rerender } = render(<Palette tick={0} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "terminal" } });
    expect(await screen.findByText("Resources · 2 of 60")).toBeInTheDocument();
    // Typing on: the answer is "terminal"'s until "terminal-d"'s comes.
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "terminal-d" } });
    expect(screen.getByText("terminal-db")).toBeInTheDocument();
    expect(screen.queryByText(/of 60/)).toBeNull();
    expect(screen.getByText("Resources")).toBeInTheDocument();
    // The search under way still shows the last one's answer.
    await waitFor(() => expect(useSearchMock).toHaveBeenLastCalledWith("terminal-d"));
    hookState.searchPlaceholder = true;
    rerender(<Palette tick={1} />);
    expect(screen.queryByText(/of 60/)).toBeNull();
  });

  it("says only to type more when every match is of one kind", async () => {
    paletteState.open = true;
    hookState.searchData = [{ name: "billing-api", kind: "Deployment", group: "apps", version: "v1", namespace: "billing", score: 0.9 }];
    hookState.searchTotal = 60;
    hookState.searchKinds = { Deployment: 60 };
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "billing" } });
    expect(await screen.findByText("1 of 60 matches shown. Type more of the name to find the others.")).toBeInTheDocument();
  });

  // "cm" names ConfigMaps already: adding configmap would leave 145 of them.
  it("says only to type more when no kind's matches would fit with it added", async () => {
    paletteState.open = true;
    hookState.searchData = [
      { name: "cm-1", kind: "ConfigMap", version: "v1", namespace: "kg-audit-many", score: 0.9 },
      { name: "acme", kind: "Pod", version: "v1", namespace: "shop", score: 0.2 },
    ];
    hookState.searchTotal = 150;
    hookState.searchKinds = { ConfigMap: 149, Pod: 1 };
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "cm" } });
    expect(await screen.findByText("2 of 150 matches shown. Type more of the name to find the others.")).toBeInTheDocument();
  });

  it("says nothing more when it shows all that matched", async () => {
    paletteState.open = true;
    hookState.searchData = [{ name: "billing-api", kind: "Deployment", group: "apps", version: "v1", namespace: "billing", score: 0.9 }];
    hookState.searchKinds = { Deployment: 1 };
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "billing" } });
    await screen.findByText("billing-api");
    expect(screen.queryByText(/matches shown/)).toBeNull();
  });

  it("doesn't point to allowed namespaces for kinds outside namespaces", async () => {
    paletteState.open = true;
    hookState.searchUnsearched = ["Node"];
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "web" } });
    expect(await screen.findByText(/Not searched, as you may not list it here: Node\./)).toBeInTheDocument();
    expect(screen.queryByText(/Allowed namespaces/)).toBeNull();
  });

  it("asks the search to look in the namespace in view when no namespaces are allowed", async () => {
    paletteState.open = true;
    paletteState.currentNamespace = "shop";
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "web" } });
    await waitFor(() => expect(useSearchMock).toHaveBeenLastCalledWith("web"));
    expect(hookState.searchAskedIn).toEqual(["shop"]);
    expect(screen.queryByText(/Not searched/)).toBeNull();
  });

  it("finds applications by name and opens their page", async () => {
    paletteState.open = true;
    hookState.searchData = [];
    hookState.deployments = [
      { metadata: { name: "shop-web", namespace: "prod", annotations: { "meta.helm.sh/release-name": "shop" } }, spec: { replicas: 1 }, status: { readyReplicas: 1 } },
      { metadata: { name: "billing", namespace: "prod" }, spec: { replicas: 1 }, status: { readyReplicas: 1 } },
    ];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "shop" } });

    await waitFor(() => {
      expect(screen.getByText(/Application · prod · Helm release shop/)).toBeTruthy();
    });
    expect(screen.queryByText("billing")).toBeNull();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(navigateFn).toHaveBeenCalledWith("/apps/prod/shop?source=helm");
    });
    hookState.deployments = [];
  });

  // With kg-jobs in view, "crashy" listed kg-audit-test's app first, above the
  // Applications and Resources rows of kg-jobs, and Enter opened another team's app.
  it("with a namespace in view, puts its app and its objects first, and Enter opens one there", async () => {
    paletteState.open = true;
    paletteState.currentNamespace = "kg-jobs";
    const deploy = (namespace: string) => ({ metadata: { name: "crashy", namespace }, spec: { replicas: 1 }, status: { readyReplicas: 1 } });
    hookState.deployments = [deploy("kg-audit-test"), deploy("kg-jobs")];
    hookState.searchData = [
      { name: "crashy", kind: "Deployment", group: "apps", version: "v1", namespace: "kg-audit-test", score: 1 },
      { name: "crashy", kind: "Deployment", group: "apps", version: "v1", namespace: "kg-jobs", score: 1 },
    ];
    render(<CommandPalette />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "crashy" } });
    await waitFor(() => expect(screen.getAllByText(/Application · kg-jobs/).length).toBe(1));
    const rows = screen.getAllByRole("option").map((o) => o.textContent ?? "");
    expect(rows[0]).toMatch(/Application · kg-jobs/);
    expect(rows.findIndex((r) => /Deployment · kg-jobs/.test(r))).toBeLessThan(rows.findIndex((r) => /Deployment · kg-audit-test/.test(r)));
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(navigateFn).toHaveBeenCalledWith("/apps/kg-jobs/crashy"));
    hookState.deployments = [];
  });

  // A bare pod is no app: kg-audit-test's badimage Deployment was the first row,
  // above the pod of that name in the namespace in view.
  it("puts the namespace in view's object above another namespace's app that matches as well", async () => {
    paletteState.open = true;
    paletteState.currentNamespace = "kg-jobs";
    hookState.deployments = [{ metadata: { name: "badimage", namespace: "kg-audit-test" }, spec: { replicas: 1 }, status: { readyReplicas: 0 } }];
    hookState.searchData = [{ name: "badimage", kind: "Pod", version: "v1", namespace: "kg-jobs", score: 1 }];
    render(<CommandPalette />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "badimage" } });
    await waitFor(() => expect(screen.getByText(/Application · kg-audit-test/)).toBeTruthy());
    expect(screen.getAllByRole("option")[0]?.textContent).toMatch(/Pod · kg-jobs/);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(navigateFn).toHaveBeenCalledWith("/resources/pods/kg-jobs/badimage"));
    hookState.deployments = [];
  });

  // Endpoints, a discovered kind of the core group, read "Custom resources · ".
  it("names a discovered kind's category and group, and leaves the core group's out", async () => {
    paletteState.open = true;
    registryState.groups = [
      { name: "", preferredVersion: "v1", versions: ["v1"], resources: [
        { name: "pods", group: "", version: "v1", kind: "Pod", namespaced: true, verbs: ["list"] },
        { name: "endpoints", group: "", version: "v1", kind: "Endpoints", namespaced: true, verbs: ["list"] },
      ] },
      { name: "k3s.cattle.io", preferredVersion: "v1", versions: ["v1"], resources: [{ name: "addons", group: "k3s.cattle.io", version: "v1", kind: "Addon", namespaced: true, verbs: ["list"] }] },
    ];
    render(<CommandPalette />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "endpoints" } });
    const ep = (await screen.findAllByText("Endpoints")).map((el) => el.closest("[cmdk-item]")).find(Boolean) as HTMLElement;
    expect(ep).toHaveTextContent(/^EndpointsCluster$/);
    fireEvent.change(input, { target: { value: "addon" } });
    const addon = (await screen.findAllByText("Addon")).map((el) => el.closest("[cmdk-item]")).find(Boolean) as HTMLElement;
    expect(addon).toHaveTextContent(/^AddonCustom resources · k3s.cattle.io$/);
    registryState.groups = undefined;
  });

  // The banner's Revert change and a Deployment's Roll back had no key and no
  // command: >rev and >roll found nothing, and Revert change was 46 Tabs away.
  it("offers the page's own actions as commands, named as their buttons, and runs them", async () => {
    paletteState.open = true;
    locationState.pathname = "/resources/deployments/shop/web";
    const rollBack = vi.fn();
    function Page() {
      const command = useMemo(() => ({ label: "Roll back", description: "Deployment/web", words: "rollback undo", icon: Box, shortcut: "u", run: rollBack }), []);
      usePageCommand("page", command);
      return null;
    }
    render(<><Page /><CommandPalette /></>);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ">roll" } });
    const row = (await screen.findByText(">Roll back")).closest("[cmdk-item]") as HTMLElement;
    expect(row).toHaveTextContent("Deployment/web");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(rollBack).toHaveBeenCalled());
  });

  it("lists the page's own actions among the actions, without the prefix too", async () => {
    paletteState.open = true;
    locationState.pathname = "/resources/deployments/shop/web";
    function Page() {
      const command = useMemo(() => ({ label: "Roll back", description: "Deployment/web", icon: Box, run: vi.fn() }), []);
      usePageCommand("page", command);
      return null;
    }
    render(<><Page /><CommandPalette /></>);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "roll back" } });
    const actions = (await screen.findByText("Actions")).closest("[cmdk-group]") as HTMLElement;
    expect(within(actions).getByText("Roll back")).toBeInTheDocument();
  });

  it("offers no page action where the page offers none", async () => {
    paletteState.open = true;
    locationState.pathname = "/resources/deployments/shop/web";
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: ">roll" } });
    await waitFor(() => expect(screen.queryByText(">Roll back")).toBeNull());
  });

  it("opens a cluster-scoped resource without a namespace in the address", async () => {
    paletteState.open = true;
    hookState.searchData = [
      { name: "worker-1", kind: "Node", version: "v1", namespace: null, status: "Ready" },
    ];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "worker" } });

    await waitFor(() => {
      expect(screen.getByText("worker-1")).toBeTruthy();
    });

    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(navigateFn).toHaveBeenCalledWith("/resources/nodes/worker-1");
    });
  });

  it("opens a namespace's page", async () => {
    paletteState.open = true;
    hookState.searchData = [
      { name: "staging", kind: "Namespace", version: "v1", namespace: null, status: "Active" },
    ];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "staging" } });

    await waitFor(() => {
      expect(screen.getByText("staging")).toBeTruthy();
    });

    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(navigateFn).toHaveBeenCalledWith("/resources/namespaces/staging");
    });
  });

  it("navigates to namespaced resource with namespace in path", async () => {
    paletteState.open = true;
    hookState.searchData = [
      { name: "my-deploy", kind: "Deployment", group: "apps", version: "v1", namespace: "prod", status: "Available" },
    ];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "my-deploy" } });

    await waitFor(() => {
      expect(screen.getByText("my-deploy")).toBeTruthy();
    });

    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(navigateFn).toHaveBeenCalledWith("/resources/deployments/prod/my-deploy");
    });
  });

  it("finds the kind of a result by its group, not just its kind name", async () => {
    paletteState.open = true;
    hookState.searchData = [
      { name: "my-pv", kind: "PersistentVolume", version: "v1", namespace: null, status: "Bound" },
    ];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "my-pv" } });

    await waitFor(() => {
      expect(screen.getByText("my-pv")).toBeTruthy();
    });

    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(navigateFn).toHaveBeenCalledWith("/resources/persistentvolumes/my-pv");
    });
  });

  it("shows recent resources when search is empty", async () => {
    paletteState.open = true;
    paletteState.recentResources = [
      { cluster: "default", name: "recent-pod", kind: "Pod", namespace: "default", path: "/resources/pods/default/recent-pod" },
    ];
    render(<CommandPalette />);

    await waitFor(() => {
      expect(screen.getByText("recent-pod")).toBeTruthy();
      expect(screen.getAllByText(/Recent/).length).toBeGreaterThan(0);
    });
  });

  it("shows recent resources when search is empty", async () => {
    paletteState.open = true;
    paletteState.recentResources = [
      { cluster: "default", name: "fav-svc", kind: "Service", namespace: "prod", path: "/networking/Service/prod/fav-svc", visitCount: 3, visitedAt: Date.now() },
    ];
    render(<CommandPalette />);

    await waitFor(() => {
      expect(screen.getAllByText("fav-svc").length).toBeGreaterThan(0);
      expect(screen.getAllByText(/Recent/).length).toBeGreaterThan(0);
    });
  });

  it("hides recent sections when searching", async () => {
    paletteState.open = true;
    paletteState.recentResources = [
      { cluster: "default", name: "recent-pod", kind: "Pod", namespace: "default", path: "/resources/pods/default/recent-pod", visitedAt: Date.now() - 1000, visitCount: 1 },
      { cluster: "default", name: "fav-svc", kind: "Service", namespace: "prod", path: "/networking/Service/prod/fav-svc", visitedAt: Date.now(), visitCount: 3 },
    ];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "something" } });

    await waitFor(() => {
      // Recent sections should not appear while typing
      expect(screen.queryByText(/Recent/)).toBeNull();
    });
  });

  it("shows contextual suggestions on the overview", async () => {
    paletteState.open = true;
    locationState.pathname = "/";
    locationState.search = "";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(within(suggestedGroup()).getByText("Checks")).toBeTruthy();
    });
  });

  it("shows contextual suggestions on the monitoring page", async () => {
    paletteState.open = true;
    locationState.pathname = "/monitoring";
    locationState.search = "";
    render(<CommandPalette />);

    // Monitoring opens on Restarts.
    await waitFor(() => {
      expect(within(suggestedGroup()).getByText("Timeline")).toBeTruthy();
    });
  });

  it("shows contextual suggestions on the security page", async () => {
    paletteState.open = true;
    locationState.pathname = "/security";
    locationState.search = "";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(within(suggestedGroup()).getByText("Access")).toBeTruthy();
    });
  });

  it("shows contextual suggestions on the checks tab", async () => {
    paletteState.open = true;
    locationState.pathname = "/security";
    locationState.search = "?tab=checks";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(within(suggestedGroup()).getByText("Overview")).toBeTruthy();
    });
  });

  it("shows contextual suggestions on the rightsizing tab", async () => {
    paletteState.open = true;
    locationState.pathname = "/monitoring";
    locationState.search = "?tab=rightsizing";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(within(suggestedGroup()).getByText("Restarts")).toBeTruthy();
    });
  });

  it("shows contextual suggestions on the clusters page", async () => {
    paletteState.open = true;
    locationState.pathname = "/clusters";
    locationState.search = "";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(within(suggestedGroup()).getByText("Compare")).toBeTruthy();
    });
  });

  it("shows contextual suggestions on the apps page", async () => {
    paletteState.open = true;
    locationState.pathname = "/apps";
    locationState.search = "";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(within(suggestedGroup()).getByText("GitOps")).toBeTruthy();
    });
  });

  it("shows contextual suggestions on the gitops tab", async () => {
    paletteState.open = true;
    locationState.pathname = "/apps";
    locationState.search = "?tab=gitops";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(within(suggestedGroup()).getByText("Drift policies")).toBeTruthy();
    });
  });

  it("shows contextual suggestions on the alerts tab", async () => {
    paletteState.open = true;
    locationState.pathname = "/monitoring";
    locationState.search = "?tab=alerts";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(within(suggestedGroup()).getByText("Overview")).toBeTruthy();
    });
  });

  it("shows contextual suggestions on the compare tab", async () => {
    paletteState.open = true;
    locationState.pathname = "/clusters";
    locationState.search = "?tab=compare";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(within(suggestedGroup()).getByText("All clusters")).toBeTruthy();
    });
  });

  it("doesn't suggest the tab you're on", async () => {
    paletteState.open = true;
    locationState.pathname = "/monitoring";
    locationState.search = "?tab=rightsizing";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(within(suggestedGroup()).getByText("Restarts")).toBeTruthy();
    });
    expect(within(suggestedGroup()).queryByText("Rightsizing")).toBeNull();
  });

  it("shows contextual suggestions for resource detail pages", async () => {
    paletteState.open = true;
    locationState.pathname = "/resources/deployments/default/my-app";
    locationState.search = "";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(within(suggestedGroup()).getByText("Events for my-app")).toBeTruthy();
      expect(within(suggestedGroup()).getByText("Timeline")).toBeTruthy();
    });
  });

  it("hides contextual suggestions when typing in search", async () => {
    paletteState.open = true;
    locationState.pathname = "/";
    render(<CommandPalette />);

    // Contextual should be visible initially
    await waitFor(() => {
      expect(screen.getByText(/Suggested/)).toBeTruthy();
    });

    // Start typing
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "ab" } });

    await waitFor(() => {
      expect(screen.queryByText(/Suggested/)).toBeNull();
    });
  });

  it("shows loading spinner when search is fetching", async () => {
    paletteState.open = true;
    hookState.searchFetching = true;
    const { container } = render(<CommandPalette />);

    await waitFor(() => {
      expect(container.querySelector(".animate-spin")).toBeTruthy();
    });
  });

  it("shows globe icon for @ prefix", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "@" } });

    // The input area should have a Globe icon (which is an SVG)
    await waitFor(() => {
      expect(screen.getByPlaceholderText("Switch cluster context…")).toBeTruthy();
    });
  });

  it("shows hash icon for # prefix", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "#" } });

    await waitFor(() => {
      expect(screen.getByPlaceholderText("Switch namespace…")).toBeTruthy();
    });
  });

  it("shows chevron icon for > prefix", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ">" } });

    await waitFor(() => {
      expect(screen.getByPlaceholderText("Run a command…")).toBeTruthy();
    });
  });

  it("shows placeholder for : prefix", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ":" } });

    await waitFor(() => {
      expect(screen.getByPlaceholderText("Resource kind…")).toBeTruthy();
    });
  });

  it("renders kind badges when enabled", async () => {
    paletteState.open = true;
    paletteState.cmdkKindBadges = true;
    hookState.searchData = [
      { name: "badged-pod", kind: "Pod", namespace: "default", status: "Running" },
    ];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "badged" } });

    await waitFor(() => {
      expect(screen.getByText("badged-pod")).toBeTruthy();
    });
  });

  it("renders highlighted text when highlight matches enabled", async () => {
    paletteState.open = true;
    paletteState.cmdkHighlightMatches = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ":pods" } });

    await waitFor(() => {
      // With highlight enabled, text is rendered through HighlightedText
      expect(screen.getAllByText(/pod/i).length).toBeGreaterThan(0);
    });
  });

  it("> prefix filters to sidebar command", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ">sidebar" } });

    await waitFor(() => {
      expect(screen.getAllByText(/sidebar/i).length).toBeGreaterThan(0);
    });
  });

  it(">clear all terminals closes the dock's tabs as their × does, so pinned ones stay and edits ask first", async () => {
    paletteState.open = true;
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: ">clear all terminals" } });
    fireEvent.click(await screen.findByRole("option", { name: />clear all terminals/ }));
    expect(dockTabs.closeAllDockTabs).toHaveBeenCalledOnce();
  });

  it("Compare resources and >compare resources open the page that diffs two objects", async () => {
    paletteState.open = true;
    const { unmount } = render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "compare resources" } });
    fireEvent.click(await screen.findByRole("option", { name: /^Compare resources/ }));
    expect(navigateFn).toHaveBeenLastCalledWith("/compare");
    unmount();
    paletteState.open = true;
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: ">compare resources" } });
    fireEvent.click(await screen.findByRole("option", { name: />compare resources/ }));
    expect(navigateFn).toHaveBeenLastCalledWith("/compare");
  });

  it("offers no entries that only open a page while promising an action, nor > copies of plain search", async () => {
    paletteState.open = true;
    render(<CommandPalette />);
    const input = screen.getByRole("combobox");
    for (const q of ["Restart a deployment", "Scale a workload", "Delete a resource", "View pod logs", "Troubleshoot a problem"]) {
      fireEvent.change(input, { target: { value: q } });
      await waitFor(() => expect(screen.queryByRole("option", { name: new RegExp(`^${q}`) }), q).toBeNull());
    }
    for (const q of [">incident response", ">audit log", ">certificates", ">settings", ">webhooks", ">port forwards", ">drift detection"]) {
      fireEvent.change(input, { target: { value: q } });
      await waitFor(() => expect(screen.queryByRole("option", { name: new RegExp(`^${q}`) }), q).toBeNull());
    }
  });

  it(">cluster switcher opens the ⌘⇧K switcher", async () => {
    const opened = vi.fn();
    window.addEventListener(OPEN_CLUSTER_SWITCHER_EVENT, opened);
    paletteState.open = true;
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: ">cluster switcher" } });
    fireEvent.click(await screen.findByRole("option", { name: />cluster switcher/ }));
    window.removeEventListener(OPEN_CLUSTER_SWITCHER_EVENT, opened);
    expect(opened).toHaveBeenCalledOnce();
    expect(navigateFn).not.toHaveBeenCalled();
  });

  it("shows the new terminal key this platform leaves to the page, not Ctrl+Shift+T, which the browser keeps off a Mac", async () => {
    paletteState.open = true;
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: ">terminal new" } });
    const row = await screen.findByRole("option", { name: />terminal new/ });
    expect([...row.querySelectorAll("kbd")].map((k) => k.textContent).join(" ")).toBe("Ctrl+Shift+`");
  });

  it("> prefix shows terminal commands", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ">terminal" } });

    await waitFor(() => {
      expect(screen.getAllByText(/terminal/i).length).toBeGreaterThan(0);
    });
  });

  it("> prefix shows theme commands", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ">dark" } });

    await waitFor(() => {
      expect(screen.getAllByText(/dark/i).length).toBeGreaterThan(0);
    });
  });

  it(": prefix shows matching kubectl entries", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ":deploy" } });

    await waitFor(() => {
      expect(screen.getAllByText(/deploy/i).length).toBeGreaterThan(0);
    });
  });

  it(": prefix navigates on selection", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ":nodes" } });

    await waitFor(() => {
      expect(screen.getAllByText(/node/i).length).toBeGreaterThan(0);
    });

    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(navigateFn).toHaveBeenCalled();
    });
  });

  it(": with a namespace opens the kind there, completing the name", async () => {
    paletteState.open = true;
    hookState.namespaces = [{ metadata: { name: "kube-system" } }, { metadata: { name: "kube-public" } }, { metadata: { name: "shop" } }];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ":po kube-s" } });
    await waitFor(() => {
      expect(screen.getByText(":po kube-system")).toBeTruthy();
    });
    expect(screen.queryByText(":po shop")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(navigateFn).toHaveBeenCalledWith("/resources/pods?ns=kube-system");
    });
  });

  it(": finds custom resources by their names and short names", async () => {
    paletteState.open = true;
    registryState.groups = [
      { name: "cert-manager.io", preferredVersion: "v1", versions: ["v1"], resources: [{ group: "cert-manager.io", version: "v1", kind: "Certificate", name: "certificates", namespaced: true, verbs: ["get", "list"], shortNames: ["cert", "certs"] }] },
      { name: "", preferredVersion: "v1", versions: ["v1"], resources: [{ group: "", version: "v1", kind: "Pod", name: "pods", namespaced: true, verbs: ["get", "list"], shortNames: ["po"] }] },
    ];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ":cert" } });
    await waitFor(() => {
      expect(screen.getByText(":cert")).toBeTruthy();
    });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(navigateFn).toHaveBeenCalledWith("/resources/certificates.cert-manager.io");
    });
    registryState.groups = undefined;
  });

  it("opens with initialSearch pre-filled", async () => {
    paletteState.open = true;
    paletteState.commandPaletteInitialSearch = "#";
    render(<CommandPalette />);

    await waitFor(() => {
      expect(screen.getByPlaceholderText("Switch namespace…")).toBeTruthy();
    });
  });

  it("shows 'Contexts' heading in @ mode", async () => {
    paletteState.open = true;
    hookState.contexts = ["ctx-1"];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "@" } });

    await waitFor(() => {
      expect(screen.getByText(/Contexts/)).toBeTruthy();
    });
  });

  it("shows 'Namespaces' heading in # mode", async () => {
    paletteState.open = true;
    hookState.namespaces = [{ metadata: { name: "ns-1" } }];
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "#" } });

    await waitFor(() => {
      expect(screen.getByText(/Namespaces/)).toBeTruthy();
    });
  });

  it("shows 'Quick Access' heading in : mode", async () => {
    paletteState.open = true;
    render(<CommandPalette />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: ":" } });

    await waitFor(() => {
      expect(screen.getByText(/Quick access/)).toBeTruthy();
    });
  });

  it("renders pinned resource with namespace in path", async () => {
    paletteState.open = true;
    paletteState.recentResources = [
      { cluster: "default", name: "my-cm", kind: "ConfigMap", namespace: "prod", path: "/config/ConfigMap/prod/my-cm", visitedAt: Date.now(), visitCount: 2 },
    ];
    render(<CommandPalette />);

    await waitFor(() => {
      expect(screen.getAllByText("my-cm").length).toBeGreaterThan(0);
    });
  });

  it("renders cluster-scoped pinned resource", async () => {
    paletteState.open = true;
    paletteState.recentResources = [
      { cluster: "default", name: "my-node", kind: "Node", namespace: "", path: "/resources/nodes/my-node", visitedAt: Date.now(), visitCount: 2 },
    ];
    render(<CommandPalette />);

    await waitFor(() => {
      expect(screen.getAllByText("my-node").length).toBeGreaterThan(0);
    });
  });

  describe("k9s-style keys and commands", () => {
    const input = () => screen.getByRole("combobox");
    const type = (value: string) => fireEvent.change(input(), { target: { value } });
    const press = (key: string) => fireEvent.keyDown(input(), { key });
    const firstOption = () => screen.getAllByRole("option").find((o) => o.getAttribute("aria-disabled") !== "true");

    it("closes with Escape", () => {
      paletteState.open = true;
      render(<CommandPalette />);
      press("Escape");
      expect(paletteState.setOpen).toHaveBeenCalledWith(false);
    });

    it("clears a : query with the first Escape and closes with the second", async () => {
      paletteState.open = true;
      render(<CommandPalette />);
      type(":dep");
      press("Escape");
      await waitFor(() => expect(input()).toHaveValue(""));
      expect(paletteState.setOpen).not.toHaveBeenCalled();
      press("Escape");
      expect(paletteState.setOpen).toHaveBeenCalledWith(false);
    });

    it("goes back to the mode it opened in before closing", async () => {
      paletteState.open = true;
      paletteState.commandPaletteInitialSearch = ":";
      render(<CommandPalette />);
      await waitFor(() => expect(input()).toHaveValue(":"));
      type(":dep");
      press("Escape");
      await waitFor(() => expect(input()).toHaveValue(":"));
      expect(paletteState.setOpen).not.toHaveBeenCalled();
      press("Escape");
      expect(paletteState.setOpen).toHaveBeenCalledWith(false);
    });

    it("goes back to : from the cluster list :ctx opened, as from any : command", async () => {
      paletteState.open = true;
      paletteState.commandPaletteInitialSearch = ":";
      render(<CommandPalette />);
      await waitFor(() => expect(input()).toHaveValue(":"));
      type(":ctx");
      await waitFor(() => expect(firstOption()).toBeDefined());
      press("Enter");
      await waitFor(() => expect(input()).toHaveValue("@"));
      press("Escape");
      await waitFor(() => expect(input()).toHaveValue(":"));
      press("Escape");
      expect(paletteState.setOpen).toHaveBeenCalledWith(false);
    });

    it("picks the namespace typed in full with Enter, not 'all'", async () => {
      paletteState.open = true;
      hookState.namespaces = [{ metadata: { name: "kg-audit-test" } }, { metadata: { name: "kg-audit-many" } }, { metadata: { name: "default" } }];
      render(<CommandPalette />);
      type("#kg-audit-many");
      await waitFor(() => expect(firstOption()).toHaveTextContent("kg-audit-many"));
      press("Enter");
      await waitFor(() => expect(paletteState.setCurrentNamespace).toHaveBeenCalledWith("kg-audit-many"));
    });

    it("picks the typed namespace when Enter comes right after the typing", async () => {
      paletteState.open = true;
      hookState.namespaces = [{ metadata: { name: "kg-audit-test" } }, { metadata: { name: "kg-audit-many" } }, { metadata: { name: "default" } }];
      render(<CommandPalette />);
      type("#kg-audit-many");
      press("Enter");
      await waitFor(() => expect(paletteState.setCurrentNamespace).toHaveBeenCalledWith("kg-audit-many"));
      expect(paletteState.setCurrentNamespace).toHaveBeenCalledTimes(1);
    });

    it(":ns switches to a namespace the list doesn't have", async () => {
      paletteState.open = true;
      hookState.namespaces = [{ metadata: { name: "shop" } }];
      render(<CommandPalette />);
      type(":ns team-a");
      await waitFor(() => expect(firstOption()).toHaveTextContent(":ns team-a"));
      press("Enter");
      await waitFor(() => expect(paletteState.setCurrentNamespace).toHaveBeenCalledWith("team-a"));
    });

    // k9s's forms after a kind (its README): /text filters, app=web and -l
    // select by label, @name is a cluster; only a bare word is a namespace.
    it.each([
      [":po /web", "/resources/pods?q=web"],
      [":po /^api-/", "/resources/pods?q=%2F%5Eapi-%2F"],
      [":po app=web,tier=front", "/resources/pods?q=app%3Dweb%2Ctier%3Dfront"],
      [":po -l app in (web, api)", "/resources/pods?q=-l+app+in+%28web%2C+api%29"],
      [":po -f agw", "/resources/pods?q=-f+agw"],
      [":po kube-system /web", "/resources/pods?ns=kube-system&q=web"],
      [":po @lab-down", "/resources/pods?ctx=lab-down"],
      [":po @lab kube-system app=web", "/resources/pods?ns=kube-system&ctx=lab-down&q=app%3Dweb"],
      [":po -f agw /web", "/resources/pods?q=web+-f+agw"],
      [":po -l app=web @lab-down", "/resources/pods?ctx=lab-down&q=-l+app%3Dweb"],
    ])("%s opens %s and leaves the namespace alone unless one is named", async (typed, to) => {
      paletteState.open = true;
      hookState.namespaces = [{ metadata: { name: "kube-system" } }, { metadata: { name: "shop" } }];
      hookState.contexts = ["default", "lab-down"];
      render(<CommandPalette />);
      type(typed);
      await waitFor(() => expect(firstOption()).toHaveTextContent(typed.split(" ")[0]!));
      press("Enter");
      await waitFor(() => expect(navigateFn).toHaveBeenCalledWith(to));
      expect(paletteState.setCurrentNamespace).not.toHaveBeenCalled();
    });

    it.each([":deploy kg-apps web", ":ns /web", "#app=web", ":ns kg-apps web", ":po @nowhere"])("%s says what isn't a namespace or cluster and does nothing on Enter", async (typed) => {
      paletteState.open = true;
      hookState.namespaces = [{ metadata: { name: "kg-apps" } }, { metadata: { name: "shop" } }];
      hookState.contexts = ["default", "lab-down"];
      render(<CommandPalette />);
      type(typed);
      await waitFor(() => expect(screen.getByRole("option", { name: /isn't a namespace name|No cluster named/ })).toHaveAttribute("aria-disabled", "true"));
      expect(firstOption()).toBeUndefined();
      press("Enter");
      await new Promise((r) => setTimeout(r, 20));
      expect(navigateFn).not.toHaveBeenCalled();
      expect(paletteState.setCurrentNamespace).not.toHaveBeenCalled();
    });

    // k9s answers an unknown command with "command not found" and stays put.
    // :oy, a part of deploy's name, opened Deployments.
    it.each([":bogus", ":dir", ":oy", ":bogus kube-system"])("%s says there is no such command and goes nowhere on Enter", async (typed) => {
      paletteState.open = true;
      render(<CommandPalette />);
      type(typed);
      const word = typed.slice(1).split(" ")[0];
      await waitFor(() => expect(screen.getByRole("option", { name: new RegExp(`No :${word} command`) })).toHaveAttribute("aria-disabled", "true"));
      expect(firstOption()).toBeUndefined();
      press("Enter");
      await new Promise((r) => setTimeout(r, 20));
      expect(navigateFn).not.toHaveBeenCalled();
    });

    it(":po with a namespace the list doesn't have opens the kind there, saying so", async () => {
      paletteState.open = true;
      hookState.namespaces = [{ metadata: { name: "shop" } }];
      render(<CommandPalette />);
      type(":po team-a");
      await waitFor(() => expect(firstOption()).toHaveTextContent(":po team-a"));
      expect(firstOption()).toHaveTextContent(/not in the list of namespaces/i);
      press("Enter");
      await waitFor(() => expect(navigateFn).toHaveBeenCalledWith("/resources/pods?ns=team-a"));
    });

    it("gives the input the focus back after a click on a row that keeps the palette open", async () => {
      paletteState.open = true;
      render(<CommandPalette />);
      type(">switch namespace");
      const row = await screen.findByRole("option", { name: /switch namespace/ });
      // Pressing the pointer on a row moves the focus to the list, as in a browser.
      document.querySelector<HTMLElement>("[cmdk-list]")?.focus();
      expect(input()).not.toHaveFocus();
      fireEvent.click(row);
      await waitFor(() => expect(input()).toHaveValue("#"));
      await waitFor(() => expect(input()).toHaveFocus());
    });

    it("names its input for screen readers", () => {
      paletteState.open = true;
      render(<CommandPalette />);
      expect(screen.getByRole("combobox", { name: "Command palette" })).toBeInTheDocument();
    });

    it("picks the context that matches best with Enter", async () => {
      paletteState.open = true;
      paletteState.currentContext = "prod";
      hookState.contexts = ["prod", "kind-staging", "staging"];
      render(<CommandPalette />);
      type("@staging");
      await waitFor(() => expect(firstOption()).toHaveTextContent("staging"));
      press("Enter");
      await waitFor(() => expect(switchContext).toHaveBeenCalledWith("staging", expect.anything()));
    });

    it(":ns with a name switches namespace; :ns alone opens the Namespaces list", async () => {
      paletteState.open = true;
      hookState.namespaces = [{ metadata: { name: "kube-system" } }, { metadata: { name: "shop" } }];
      const { unmount } = render(<CommandPalette />);
      type(":ns kube-s");
      await waitFor(() => expect(screen.getByText(":ns kube-system")).toBeTruthy());
      press("Enter");
      await waitFor(() => expect(paletteState.setCurrentNamespace).toHaveBeenCalledWith("kube-system"));
      expect(navigateFn).not.toHaveBeenCalled();
      unmount();

      paletteState.open = true;
      render(<CommandPalette />);
      type(":ns");
      await waitFor(() => expect(firstOption()).toHaveTextContent(":ns"));
      press("Enter");
      await waitFor(() => expect(navigateFn).toHaveBeenCalledWith("/resources/namespaces"));
    });

    it(":ctx switches the palette to contexts and stays open", async () => {
      paletteState.open = true;
      hookState.contexts = ["prod", "staging"];
      render(<CommandPalette />);
      type(":ctx");
      await waitFor(() => expect(firstOption()).toHaveTextContent(":ctx"));
      press("Enter");
      await waitFor(() => expect(input()).toHaveValue("@"));
      expect(paletteState.setOpen).not.toHaveBeenCalledWith(false);
      expect(screen.getByText("staging")).toBeTruthy();
    });

    it(":ctx with a name lists the matching contexts", async () => {
      paletteState.open = true;
      hookState.contexts = ["prod", "staging"];
      render(<CommandPalette />);
      type(":ctx stag");
      await waitFor(() => expect(firstOption()).toHaveTextContent(":ctx staging"));
      press("Enter");
      await waitFor(() => expect(switchContext).toHaveBeenCalledWith("staging", expect.anything()));
    });

    // kubectx - and kubens - go back to the one before; "-" matched every name with a hyphen.
    it(":ctx - goes back to the cluster switched from last, and :ns - to this cluster's namespace before", async () => {
      paletteState.open = true;
      paletteState.currentContext = "prod";
      paletteState.currentNamespace = "shop";
      hookState.contexts = ["prod", "kind-staging", "staging"];
      hookState.namespaces = [{ metadata: { name: "kube-system" } }, { metadata: { name: "shop" } }, { metadata: { name: "web-a" } }];
      // gone has left the kubeconfig; staging's namespace is staging's.
      useFleetStore.setState({ recentClusters: ["prod", "gone", "staging"], previousNamespaces: { prod: "kube-system", staging: "web-a" } });
      const { unmount } = render(<CommandPalette />);
      type(":ctx -");
      await waitFor(() => expect(firstOption()).toHaveTextContent(":ctx -"));
      expect(firstOption()).toHaveTextContent("Back to staging");
      expect(screen.getAllByRole("option")).toHaveLength(1);
      press("Enter");
      await waitFor(() => expect(switchContext).toHaveBeenCalledWith("staging", expect.anything()));
      unmount();

      paletteState.open = true;
      render(<CommandPalette />);
      type(":ns -");
      await waitFor(() => expect(firstOption()).toHaveTextContent("Back to kube-system"));
      expect(screen.getAllByRole("option")).toHaveLength(1);
      press("Enter");
      await waitFor(() => expect(paletteState.setCurrentNamespace).toHaveBeenCalledWith("kube-system"));
    });

    it.each([":ctx -", ":ns -"])("%s says there is nothing to go back to, and does nothing on Enter", async (typed) => {
      paletteState.open = true;
      paletteState.currentContext = "prod";
      hookState.contexts = ["prod", "staging"];
      hookState.namespaces = [{ metadata: { name: "web-a" } }];
      useFleetStore.setState({ recentClusters: ["prod"], previousNamespaces: { staging: "web-a" } });
      render(<CommandPalette />);
      type(typed);
      await waitFor(() => expect(screen.getByRole("option", { name: /No cluster to go back to|No namespace to go back to/ })).toHaveAttribute("aria-disabled", "true"));
      expect(firstOption()).toBeUndefined();
      press("Enter");
      await new Promise((r) => setTimeout(r, 20));
      expect(switchContext).not.toHaveBeenCalled();
      expect(paletteState.setCurrentNamespace).not.toHaveBeenCalled();
    });

    it(":aliases lists every command with its other names", async () => {
      paletteState.open = true;
      render(<CommandPalette />);
      type(":alias");
      await waitFor(() => expect(firstOption()).toHaveTextContent(":alias"));
      press("Enter");
      await waitFor(() => expect(input()).toHaveValue(":aliases "));
      expect(screen.getByText(/Pods · :pod :po/)).toBeTruthy();
      expect(screen.getByText(/Health checks|Checks · :popeye/)).toBeTruthy();
    });

    it(":q closes the palette; :quota opens Resource quotas", async () => {
      paletteState.open = true;
      const { unmount } = render(<CommandPalette />);
      type(":q");
      await waitFor(() => expect(firstOption()).toHaveTextContent(":q"));
      press("Enter");
      await waitFor(() => expect(paletteState.setOpen).toHaveBeenCalledWith(false));
      expect(navigateFn).not.toHaveBeenCalled();
      unmount();

      paletteState.open = true;
      render(<CommandPalette />);
      type(":quota");
      await waitFor(() => expect(firstOption()).toHaveTextContent(":quota"));
      press("Enter");
      await waitFor(() => expect(navigateFn).toHaveBeenCalledWith("/resources/resourcequotas"));
    });

    it.each([
      [":changes", "/timeline?show=changes"],
      [":events", "/timeline?show=events"],
      [":pulse", "/"],
      [":popeye", "/security?tab=checks"],
      [":pf", "/clusters?tab=forwards"],
      [":helm", "/apps?tab=helm"],
      [":xray", "/apps"],
    ])("%s opens %s", async (cmd, path) => {
      paletteState.open = true;
      render(<CommandPalette />);
      type(cmd);
      await waitFor(() => expect(firstOption()).toHaveTextContent(cmd));
      press("Enter");
      await waitFor(() => expect(navigateFn).toHaveBeenCalledWith(path));
    });

    it(":xray on an object's page opens its related resources", async () => {
      paletteState.open = true;
      locationState.pathname = "/resources/deployments/shop/web";
      render(<CommandPalette />);
      type(":xray");
      await waitFor(() => expect(firstOption()).toHaveTextContent("Related resources of web"));
      press("Enter");
      await waitFor(() => expect(navigateFn).toHaveBeenCalledWith("/resources/deployments/shop/web?tab=overview"));
    });

    it("opens > with switching first, then the open object's actions, preferences last", async () => {
      paletteState.open = true;
      locationState.pathname = "/resources/pods/shop/web-1";
      render(<CommandPalette />);
      type(">");
      await waitFor(() => expect(screen.getAllByRole("option").length).toBeGreaterThan(5));
      const labels = screen.getAllByRole("option").map((o) => o.textContent ?? "");
      expect(labels[0]).toContain(">switch cluster");
      expect(labels[1]).toContain(">switch namespace");
      expect(labels[2]).toContain(">logs");
      expect(labels[3]).toContain(">shell");
      const at = (text: string) => labels.findIndex((l) => l.includes(text));
      expect(at(">theme dark")).toBeGreaterThan(at(">terminal new"));
      expect(at(">refresh")).toBe(labels.length - 1);
    });

    it("shows a row's keyboard shortcut", async () => {
      paletteState.open = true;
      render(<CommandPalette />);
      type(">switch cluster");
      await waitFor(() => expect(firstOption()).toHaveTextContent(">switch cluster"));
      const kbds = [...firstOption()!.querySelectorAll("kbd")].map((k) => k.textContent);
      expect(kbds).toContain("K");
    });

    it(">switch namespace turns the palette into namespace mode", async () => {
      paletteState.open = true;
      render(<CommandPalette />);
      type(">switch namespace");
      await waitFor(() => expect(firstOption()).toHaveTextContent(">switch namespace"));
      press("Enter");
      await waitFor(() => expect(input()).toHaveValue("#"));
    });

    it("puts objects whose name starts with the query above pages that only start with it too", async () => {
      paletteState.open = true;
      hookState.searchData = [
        { name: "api-gateway", kind: "Deployment", group: "apps", version: "v1", namespace: "shop", status: "Available" },
      ];
      render(<CommandPalette />);
      type("api");
      await waitFor(() => expect(firstOption()).toHaveTextContent("api-gateway"));
      expect(screen.getByText("API services")).toBeTruthy();
      press("Enter");
      await waitFor(() => expect(navigateFn).toHaveBeenCalledWith("/resources/deployments/shop/api-gateway"));
    });

    it("puts a page named exactly as typed above objects that only start with it", async () => {
      paletteState.open = true;
      hookState.searchData = [
        { name: "pods-cleaner", kind: "CronJob", group: "batch", version: "v1", namespace: "ops", status: "Active" },
      ];
      render(<CommandPalette />);
      type("pods");
      await waitFor(() => expect(screen.getByText("pods-cleaner")).toBeTruthy());
      await waitFor(() => expect(firstOption()).toHaveTextContent("Pods"));
      expect(firstOption()).not.toHaveTextContent("pods-cleaner");
    });

    it("lists objects whose name matches before ones the server found otherwise", async () => {
      paletteState.open = true;
      hookState.searchData = [
        { name: "notification-svc-1", kind: "Pod", version: "v1", namespace: "shop", status: "CrashLoopBackOff" },
        { name: "crashy", kind: "Pod", version: "v1", namespace: "shop", status: "CrashLoopBackOff" },
      ];
      render(<CommandPalette />);
      type("crash");
      await waitFor(() => expect(firstOption()).toHaveTextContent("crashy"));
    });

    it("shows no namespace for a recent cluster-scoped object", async () => {
      paletteState.open = true;
      paletteState.recentResources = [
        { cluster: "default", name: "worker-1", kind: "node", namespace: "_", path: "/resources/nodes/worker-1", visitedAt: Date.now(), visitCount: 1 },
        { cluster: "default", name: "web-1", kind: "pod", namespace: "shop", path: "/resources/pods/shop/web-1", visitedAt: Date.now(), visitCount: 1 },
      ];
      render(<CommandPalette />);
      await waitFor(() => expect(screen.getByText("worker-1")).toBeTruthy());
      expect(screen.getByText("Node")).toBeTruthy();
      expect(screen.getByText("Pod · shop")).toBeTruthy();
      expect(document.body.textContent).not.toContain("_");
    });

    it("lists only the current cluster's recently opened objects", async () => {
      paletteState.open = true;
      paletteState.recentResources = [
        { cluster: "staging", name: "web-staging", kind: "pod", namespace: "shop", path: "/resources/pods/shop/web-staging", visitedAt: Date.now(), visitCount: 1 },
        { cluster: "default", name: "web-here", kind: "pod", namespace: "shop", path: "/resources/pods/shop/web-here", visitedAt: Date.now(), visitCount: 1 },
      ];
      render(<CommandPalette />);
      await waitFor(() => expect(screen.getByText("web-here")).toBeTruthy());
      expect(screen.queryByText("web-staging")).toBeNull();
    });
  });

  // Rows that move under the pointer: a click aimed at one row mustn't open
  // the one that took its place (the Applications map for "dep"), nor hit the
  // backdrop when the list got shorter, and close the palette.
  describe("a list that moves under the pointer", () => {
    const Palette = CommandPalette as unknown as (p: { tick: number }) => ReactElement;
    let now = 0;
    beforeEach(() => {
      now = 10_000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const optionIndex = (name: RegExp) => screen.getAllByRole("option").findIndex((o) => name.test(o.textContent ?? ""));

    it("keeps the rows where they are when the typing rests and the search starts", async () => {
      paletteState.open = true;
      render(<CommandPalette />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "dep" } });
      const before = optionIndex(/^Deployments/);
      expect(before).toBeGreaterThanOrEqual(0);
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("dep"));
      expect(optionIndex(/^Deployments/)).toBe(before);
    });

    it("doesn't open a row that slid under a still pointer until the rows have stayed put", () => {
      paletteState.open = true;
      const { rerender } = render(<Palette tick={0} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "dep" } });
      now += 1_000;
      // The pointer goes to Deployments; then an object arrives and the rows move.
      fireEvent.pointerMove(screen.getAllByRole("option").find((o) => /^Deployments/.test(o.textContent ?? ""))!);
      hookState.searchData = [{ name: "dep-web", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={1} />);
      const slid = screen.getByRole("option", { name: /dep-web/ });
      fireEvent.click(slid);
      expect(navigateFn).not.toHaveBeenCalled();
      expect(paletteState.setOpen).not.toHaveBeenCalled();
      // Once the rows have stayed put, the row under the pointer is what the user sees.
      now += 300;
      fireEvent.click(slid);
      expect(navigateFn).toHaveBeenCalledWith(expect.stringContaining("dep-web"));
    });

    it("opens the row the pointer moved onto at once, though the rows just changed", () => {
      paletteState.open = true;
      const { rerender } = render(<Palette tick={0} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "dep" } });
      now += 1_000;
      hookState.searchData = [{ name: "dep-web", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={1} />);
      const row = screen.getByRole("option", { name: /dep-web/ });
      fireEvent.pointerMove(row);
      hookState.searchData = [...hookState.searchData, { name: "dep-api", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={2} />);
      fireEvent.click(screen.getByRole("option", { name: /dep-web/ }));
      expect(navigateFn).toHaveBeenCalledWith(expect.stringContaining("dep-web"));
    });

    const list = () => document.querySelector<HTMLElement>("[cmdk-list]")!;

    // For keys the order is the ranking's, as it always was: Enter opens the best match,
    // however fast "api" was typed (API services typed fast, api-gateway slowly).
    it("puts an object that comes after the typing rests first, highlighted, for keys", async () => {
      paletteState.open = true;
      const { rerender } = render(<Palette tick={0} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "api" } });
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("api"));
      hookState.searchData = [{ name: "api-gateway", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={1} />);
      await screen.findByRole("option", { name: /api-gateway/ });
      expect(optionIndex(/api-gateway/)).toBe(0);
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
      await waitFor(() => expect(navigateFn).toHaveBeenCalledWith(expect.stringContaining("api-gateway")));
    });

    // The list ended scrolled down with the highlighted first row out of sight.
    it("scrolls the list back to its top when the best match takes the first place", async () => {
      const scrolled = vi.spyOn(Element.prototype, "scrollTo");
      paletteState.open = true;
      const { rerender } = render(<Palette tick={0} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "api" } });
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("api"));
      scrolled.mockClear();
      hookState.searchData = [{ name: "api-gateway", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={1} />);
      await screen.findByRole("option", { name: /api-gateway/ });
      expect(scrolled.mock.contexts).toContain(list());
      expect(scrolled).toHaveBeenCalledWith({ top: 0 });
    });

    // "api": with the pointer on API services, api-gateway took its place when the objects came.
    it("keeps the rows on screen where they are while the pointer is over the list, and sorts again once it leaves", async () => {
      paletteState.open = true;
      const { rerender } = render(<Palette tick={0} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "api" } });
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("api"));
      fireEvent.pointerEnter(list());
      fireEvent.pointerMove(list());
      const before = optionIndex(/^API services/);
      expect(before).toBeGreaterThanOrEqual(0);
      hookState.searchData = [{ name: "api-gateway", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={1} />);
      await screen.findByRole("option", { name: /api-gateway/ });
      expect(optionIndex(/^API services/)).toBe(before);
      expect(optionIndex(/api-gateway/)).toBeGreaterThan(before);
      fireEvent.pointerLeave(list());
      expect(optionIndex(/api-gateway/)).toBe(0);
    });

    // Chrome sends pointerenter when the list appears under a mouse that hasn't moved since before
    // ⌘K, and that held the rows: Enter for "api" opened API services typed fast, api-gateway slowly
    // Only a pointer moved over the list aims; a still one has the click guard.
    it("doesn't keep the rows in place for a pointer that came over the list without moving, until it moves", async () => {
      paletteState.open = true;
      const { rerender } = render(<Palette tick={0} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "api" } });
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("api"));
      fireEvent.pointerEnter(list());
      hookState.searchData = [{ name: "api-gateway", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={1} />);
      await screen.findByRole("option", { name: /api-gateway/ });
      expect(optionIndex(/api-gateway/)).toBe(0);
      // Moved, it aims: what comes next goes below the rows shown.
      fireEvent.pointerMove(list());
      hookState.searchData = [...hookState.searchData, { name: "api-v2", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={2} />);
      await screen.findByRole("option", { name: /api-v2/ });
      expect(optionIndex(/api-gateway/)).toBe(0);
      expect(optionIndex(/api-v2/)).toBe(screen.getAllByRole("option").length - 1);
    });

    // A mouse moved onto row 2 at the last key: once the search settled the highlight went to row 0,
    // while the pointer stayed on the row it picked (at 30 ms per key).
    it("keeps the row the pointer moved onto while the search settles as the pick", async () => {
      paletteState.open = true;
      render(<CommandPalette />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "api" } });
      const picked = screen.getAllByRole("option")[1]!;
      fireEvent.pointerMove(picked);
      expect(picked.getAttribute("aria-selected")).toBe("true");
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("api"));
      expect(picked.getAttribute("aria-selected")).toBe("true");
    });

    // The palette's opening slide moves every row 1-3 px with the frame, which counted as the row
    // moving: a tap or a resting mouse's click on dep's first row within 150 ms of the last key did
    // nothing. A row moves when it moves in the list.
    it("counts a click on a row that only moved with the palette's frame, not in the list", () => {
      let slide = 0;
      const rect = (top: number, height: number) => ({ x: 0, y: top, top, left: 0, right: 600, bottom: top + height, width: 600, height, toJSON: () => ({}) }) as DOMRect;
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        if (this.hasAttribute("cmdk-list")) return rect(100 + slide, 400);
        const rows = [...document.querySelectorAll("[cmdk-item]")];
        return this.hasAttribute("cmdk-item") ? rect(140 + slide + rows.indexOf(this) * 40, 40) : rect(0, 0);
      });
      paletteState.open = true;
      render(<CommandPalette />);
      const box = screen.getByRole("combobox");
      fireEvent.change(box, { target: { value: "de" } });
      const first = () => screen.getAllByRole("option")[0]!;
      expect(first().textContent).toMatch(/^Deployments/);
      now += 1_000;
      // The last key, as the frame slides 2 px down: Deployments stays the list's first row.
      slide = 2;
      fireEvent.change(box, { target: { value: "dep" } });
      expect(first().textContent).toMatch(/^Deployments/);
      fireEvent.pointerDown(first());
      fireEvent.click(first());
      expect(navigateFn).toHaveBeenCalledWith(expect.stringContaining("/resources/deployments"));
    });

    // Picked by pointing while the search settled, API services went to row 15, out of sight, once the
    // pointer left the list and the rows were sorted again, and Enter opened it.
    it("keeps the rows where they are after the pointer leaves the list once it picked one, until the next key", async () => {
      paletteState.open = true;
      const { rerender } = render(<Palette tick={0} />);
      const box = screen.getByRole("combobox");
      fireEvent.change(box, { target: { value: "api" } });
      fireEvent.pointerEnter(list());
      const picked = screen.getAllByRole("option").find((o) => /^API services/.test(o.textContent ?? ""))!;
      fireEvent.pointerMove(picked);
      const at = optionIndex(/^API services/);
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("api"));
      hookState.searchData = [{ name: "api-gateway", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={1} />);
      await screen.findByRole("option", { name: /api-gateway/ });
      fireEvent.pointerLeave(list());
      expect(optionIndex(/^API services/)).toBe(at);
      expect(screen.getAllByRole("option")[at]!.getAttribute("aria-selected")).toBe("true");
      // The next key sorts them again, the best match first.
      fireEvent.change(box, { target: { value: "api-" } });
      expect(optionIndex(/api-gateway/)).toBe(0);
    });

    // A group on screen that gets more rows moved every row below it.
    it("puts rows that come while the pointer is over the list below every row shown, also in a group already shown", async () => {
      paletteState.open = true;
      hookState.searchData = [{ name: "api-gateway", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      const { rerender } = render(<Palette tick={0} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "api" } });
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("api"));
      fireEvent.pointerEnter(list());
      fireEvent.pointerMove(list());
      const names = () => screen.getAllByRole("option").map((o) => o.textContent ?? "");
      const shown = names();
      hookState.searchData = [...hookState.searchData, { name: "api-v2", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={1} />);
      await screen.findByRole("option", { name: /api-v2/ });
      expect(names().slice(0, shown.length)).toEqual(shown);
      expect(names()[shown.length]).toMatch(/api-v2/);
    });

    // "prom" showed Applications, Resources, Pages, Resources: late rows got their group's heading again.
    it("lists the rows that came while the pointer was over the list under one heading of their own", async () => {
      paletteState.open = true;
      hookState.searchData = [{ name: "api-gateway", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      const { rerender } = render(<Palette tick={0} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "api" } });
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("api"));
      fireEvent.pointerEnter(list());
      fireEvent.pointerMove(list());
      hookState.searchData = [...hookState.searchData, { name: "api-v2", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={1} />);
      await screen.findByRole("option", { name: /api-v2/ });
      const headings = [...document.querySelectorAll("[cmdk-group-heading]")].map((h) => h.textContent);
      expect(headings.filter((h) => h === "Resources")).toHaveLength(1);
      expect(headings.at(-1)).toBe("More results");
    });

    // Assistive tech and element.click() send a click with no press before it; one in the box before was taken as its press.
    it("counts a click with no press before it after a press in the search box", () => {
      paletteState.open = true;
      render(<CommandPalette />);
      const box = screen.getByRole("combobox");
      fireEvent.change(box, { target: { value: "dep" } });
      fireEvent.pointerDown(box);
      fireEvent.click(box);
      fireEvent.click(screen.getAllByRole("option").find((o) => /^Deployments/.test(o.textContent ?? ""))!);
      expect(navigateFn).toHaveBeenCalledWith(expect.stringContaining("/resources/deployments"));
    });

    // A touch's pointerleave comes before its click: the rows wait for the click.
    it("keeps the rows where they are from a press until its click, though the pointer left", async () => {
      paletteState.open = true;
      const { rerender } = render(<Palette tick={0} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "api" } });
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("api"));
      now += 1_000;
      const services = screen.getAllByRole("option").find((o) => /^API services/.test(o.textContent ?? ""))!;
      fireEvent.pointerDown(services, { pointerType: "touch" });
      fireEvent.pointerLeave(list());
      hookState.searchData = [{ name: "api-gateway", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={1} />);
      fireEvent.click(services);
      expect(navigateFn).toHaveBeenCalledWith(expect.stringContaining("/resources/apiservices"));
    });

    // "Open a terminal" showed objects an earlier word had found, which went when its own answer came.
    it("doesn't show the last search's objects whose names don't match what is typed now", () => {
      paletteState.open = true;
      hookState.searchPlaceholder = true;
      hookState.searchData = [
        { name: "order-processor", kind: "Pod", version: "v1", namespace: "shop" },
        { name: "opener-web", kind: "Pod", version: "v1", namespace: "shop" },
      ];
      render(<CommandPalette />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "opener" } });
      expect(screen.queryByRole("option", { name: /order-processor/ })).toBeNull();
      expect(screen.getByRole("option", { name: /opener-web/ })).toBeInTheDocument();
    });

    // While the typing rests the answer shown is an earlier word's; it went when this word's came.
    it("shows an earlier word's objects only where their names match what is typed now, until this word's answer comes", async () => {
      paletteState.open = true;
      hookState.searchData = [{ name: "order-processor", kind: "Pod", version: "v1", namespace: "shop" }];
      render(<CommandPalette />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "open a terminal" } });
      expect(screen.queryByRole("option", { name: /order-processor/ })).toBeNull();
      // This word's answer has it (by a label, say): then it shows.
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("open a terminal"));
      expect(screen.getByRole("option", { name: /order-processor/ })).toBeInTheDocument();
    });

    // With the pointer over the list, cmdk scrolled to the last word's highlighted row wherever the
    // new word put it ("pro" put Probe below the objects), and the list was left scrolled down with the
    // best match out of sight, with a mouse resting on the list. Chrome showed it:
    // handed a row, cmdk scrolls to the row still marked before it marks the one it picked.
    it("hands cmdk no row of the last word as highlighted when a key changes the search, with the pointer over the list", async () => {
      paletteState.open = true;
      const { rerender } = render(<Palette tick={0} />);
      const box = screen.getByRole("combobox");
      fireEvent.pointerEnter(list());
      fireEvent.pointerMove(list());
      fireEvent.change(box, { target: { value: "ap" } });
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("ap"));
      // The objects come while the pointer is over the list: below the pages, the first of which stays highlighted.
      hookState.searchData = [{ name: "api-gateway", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={1} />);
      await screen.findByRole("option", { name: /api-gateway/ });
      const was = screen.getAllByRole("option")[0]!;
      expect(was.getAttribute("aria-selected")).toBe("true");
      cmdkValues.length = 0;
      // "api" puts api-gateway first and the page that was highlighted lower down.
      fireEvent.change(box, { target: { value: "api" } });
      expect(optionIndex(/api-gateway/)).toBe(0);
      expect(cmdkValues).not.toContain(was.getAttribute("data-value"));
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("api"));
      expect(screen.getAllByRole("option")[0]!.getAttribute("aria-selected")).toBe("true");
    });

    // A tap, or a mouse resting over the palette from before it opened, has no move to aim with.
    it("doesn't open a row pressed as it moved there, without a pointer move, until the rows have stayed put", () => {
      paletteState.open = true;
      const { rerender } = render(<Palette tick={0} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "dep" } });
      now += 1_000;
      hookState.searchData = [{ name: "dep-web", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={1} />);
      const slid = screen.getByRole("option", { name: /dep-web/ });
      fireEvent.pointerDown(slid);
      fireEvent.click(slid);
      expect(navigateFn).not.toHaveBeenCalled();
      now += 300;
      fireEvent.pointerDown(slid);
      fireEvent.click(slid);
      expect(navigateFn).toHaveBeenCalledWith(expect.stringContaining("dep-web"));
    });

    // With the refining row gone, the empty list said "No results" while the search waited and ran.
    it("says it is searching, not that nothing matched, while a word no page has is searched for", async () => {
      paletteState.open = true;
      hookState.searchFetching = true;
      const { rerender } = render(<Palette tick={0} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "zqxv" } });
      expect(screen.getByText('Searching for "zqxv".', { selector: "[cmdk-empty] *" })).toBeInTheDocument();
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("zqxv"));
      expect(screen.queryByText("No results.")).toBeNull();
      hookState.searchFetching = false;
      rerender(<Palette tick={1} />);
      expect(screen.getByText("No results.")).toBeInTheDocument();
    });

    // A mouse resting over the palette, or a tap, on a row that stayed where it was: other rows changing doesn't hold it back.
    it("opens a row pressed without a pointer move at once when it hasn't moved, though others came", () => {
      paletteState.open = true;
      const { rerender } = render(<Palette tick={0} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "dep" } });
      now += 1_000;
      hookState.searchData = [{ name: "dep-web", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      rerender(<Palette tick={1} />);
      const stayed = screen.getAllByRole("option").find((o) => /^Deployments/.test(o.textContent ?? ""))!;
      fireEvent.pointerDown(stayed);
      fireEvent.click(stayed);
      expect(navigateFn).toHaveBeenCalledWith(expect.stringContaining("/resources/deployments"));
    });

    it("stays open when the list got shorter under the pointer and the click hit the backdrop", () => {
      paletteState.open = true;
      hookState.searchData = [{ name: "dep-web", kind: "Deployment", group: "apps", version: "v1", namespace: "shop" }];
      const { rerender } = render(<Palette tick={0} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "dep" } });
      now += 1_000;
      fireEvent.pointerMove(screen.getByRole("option", { name: /dep-web/ }));
      hookState.searchData = [];
      rerender(<Palette tick={1} />);
      const backdrop = screen.getByRole("dialog").querySelector(".absolute.inset-0")!;
      fireEvent.click(backdrop);
      expect(paletteState.setOpen).not.toHaveBeenCalled();
      now += 300;
      fireEvent.click(backdrop);
      expect(paletteState.setOpen).toHaveBeenCalledWith(false);
    });
  });

  // "deploy" showed and highlighted the Deployments page while the status for screen readers said
  // "No results for "deploy"": it counted only objects and applications.
  describe("the status for screen readers", () => {
    const status = () => document.querySelector("[role=status][aria-live=polite]")!.textContent;

    it("counts every row shown, pages and actions too", async () => {
      paletteState.open = true;
      render(<CommandPalette />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "deploy" } });
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("deploy"));
      const rows = screen.getAllByRole("option").length;
      expect(rows).toBeGreaterThan(0);
      expect(status()).toBe(`${rows} ${rows === 1 ? "result" : "results"} for "deploy".`);
    });

    // ":bogus" read "Resource kind mode. 1 result." while its only row, the message, was one Enter
    // can't pick: nothing was highlighted and nothing read the message out.
    it.each([
      [":bogus", "Resource kind mode. No :bogus command. :aliases lists them all."],
      [":po @nosuch", "Resource kind mode. No cluster named nosuch"],
      ["#Bad_Name", "Namespace mode. Bad_Name isn't a namespace name: only lowercase letters, digits and hyphens, at most 63 characters, starting and ending with a letter or digit"],
      // It named only the characters, which -shop has.
      ["#-shop", "Namespace mode. -shop isn't a namespace name: only lowercase letters, digits and hyphens, at most 63 characters, starting and ending with a letter or digit"],
    ])("reads out the message row of %s, which isn't a result", (typed, said) => {
      paletteState.open = true;
      hookState.contexts = [{ name: "default", cluster: "default", user: "u", namespace: "default", isCurrent: true }];
      render(<CommandPalette />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: typed } });
      expect(screen.getAllByRole("option").every((o) => o.getAttribute("aria-disabled") === "true")).toBe(true);
      expect(status()).toBe(said);
    });

    it("counts the rows shown for one letter too, and says a second searches the cluster", () => {
      paletteState.open = true;
      render(<CommandPalette />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "d" } });
      const rows = screen.getAllByRole("option").length;
      expect(status()).toBe(`${rows} results for "d". Type one more character to search cluster resources.`);
    });
  });

  // Arrowed past the fifth row, the highlight stayed just below the list's edge and the box's
  // aria-activedescendant named the row before it; after typing it named none. cmdk scrolls
  // to, and names, the row marked highlighted before the rows
  // shown had the new highlight.
  describe("the highlighted row, for keys and screen readers", () => {
    const highlighted = () => screen.getAllByRole("option").filter((o) => o.getAttribute("aria-selected") === "true");
    const activeOf = (el: Element) => el.getAttribute("aria-activedescendant");

    // Opened with an empty box (⌘K, the search button, again after Esc), the palette highlighted its
    // first row and named none: what the name depends on was worked out while it was closed.
    it("names the highlighted first row as the box's active descendant when it opens, and again when it opens next", () => {
      const Palette = CommandPalette as unknown as (p: { tick: number }) => ReactElement;
      paletteState.open = false;
      const { rerender } = render(<Palette tick={0} />);
      for (let tick = 1; tick <= 2; tick++) {
        paletteState.open = true;
        rerender(<Palette tick={tick * 2 - 1} />);
        const row = highlighted();
        expect(row).toEqual([screen.getAllByRole("option")[0]]);
        expect(activeOf(screen.getByRole("combobox"))).toBe(row[0]!.id);
        expect(activeOf(document.querySelector("[cmdk-list]")!)).toBe(row[0]!.id);
        paletteState.open = false;
        rerender(<Palette tick={tick * 2} />);
      }
    });

    it("names the highlighted row as the box's and the list's active descendant, after typing and after each arrow", async () => {
      paletteState.open = true;
      render(<CommandPalette />);
      const box = screen.getByRole("combobox");
      const list = () => document.querySelector("[cmdk-list]")!;
      fireEvent.change(box, { target: { value: "co" } });
      await waitFor(() => expect(useSearchMock).toHaveBeenCalledWith("co"));
      expect(screen.getAllByRole("option").length).toBeGreaterThan(4);
      expect(highlighted()).toEqual([screen.getAllByRole("option")[0]]);
      expect(activeOf(box)).toBe(highlighted()[0]!.id);
      expect(activeOf(list())).toBe(highlighted()[0]!.id);
      const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
      for (let i = 1; i <= 4; i++) {
        scrolled.mockClear();
        fireEvent.keyDown(box, { key: "ArrowDown" });
        const row = screen.getAllByRole("option")[i]!;
        expect(highlighted()).toEqual([row]);
        expect(activeOf(box)).toBe(row.id);
        expect(activeOf(list())).toBe(row.id);
        // Scrolled to, so it shows: the row the key moved to. jsdom re-renders every row, so this
        // passes without CommandItemRow's active prop too; the keys test in e2e/command-palette.spec.ts
        // is what fails without it.
        expect(scrolled.mock.contexts).toContain(row);
      }
    });
  });
});
