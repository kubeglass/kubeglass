// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { type ReactNode, useEffect } from "react";
import { createBrowserRouter, MemoryRouter, type NavigateFunction, useLocation, useNavigate } from "react-router";
import { RouterProvider } from "react-router/dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { contextsState, switchContextMock, toastError } = vi.hoisted(() => ({
  contextsState: { names: ["dev"] as string[], current: "" },
  switchContextMock: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/hooks/kube-query", () => ({
  useContexts: () => ({ data: contextsState.names.map((name) => ({ name, cluster: name, isCurrent: name === contextsState.current })) }),
}));
vi.mock("@/lib/context", () => ({ switchContext: switchContextMock }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { error: toastError } }));

import { useAppStore } from "@/stores/appStore";

import { namespaceInPath, scopedSearch, useUrlScope } from "../useUrlScope";

const at = { url: "" };
const nav: { go?: NavigateFunction } = {};
/** Lets the hook's next-tick address update run. */
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
function Probe() {
  useUrlScope();
  const loc = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    at.url = `${loc.pathname}${loc.search}`;
    nav.go = navigate;
  });
  return null;
}

function renderAt(url: string) {
  const qc = new QueryClient();
  const wrap = (children: ReactNode) => (
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[url]}>{children}</MemoryRouter>
    </QueryClientProvider>
  );
  return render(wrap(<Probe />));
}

describe("useUrlScope", () => {
  beforeEach(() => {
    contextsState.names = ["dev"];
    contextsState.current = "";
    switchContextMock.mockReset();
    toastError.mockReset();
    useAppStore.setState({ currentContext: "dev", currentNamespace: "all", namespaceByContext: {}, addressNamespace: null, isSwitchingContext: false, switchingContextName: "" });
  });

  it("puts the namespace in the address, and leaves out a lone cluster", async () => {
    useAppStore.setState({ currentNamespace: "shop" });
    renderAt("/monitoring?tab=alerts");
    await tick();
    expect(at.url).toBe("/monitoring?tab=alerts&ns=shop");
    act(() => useAppStore.getState().setCurrentNamespace("blog"));
    await tick();
    expect(at.url).toBe("/monitoring?tab=alerts&ns=blog");
    act(() => useAppStore.getState().setCurrentNamespace("all"));
    await tick();
    expect(at.url).toBe("/monitoring?tab=alerts&ns=all");
  });

  // A link copied on All namespaces opened the namespace the reader last used.
  it("opens a link made on all namespaces on all namespaces", async () => {
    useAppStore.setState({ currentNamespace: "shop" });
    renderAt("/resources/deployments?ns=all");
    await tick();
    expect(useAppStore.getState().currentNamespace).toBe("all");
    expect(at.url).toBe("/resources/deployments?ns=all");
  });

  it("goes back to all namespaces with Back to a page left on them", async () => {
    renderAt("/resources/pods");
    await tick();
    expect(at.url).toBe("/resources/pods?ns=all");
    await act(async () => { await nav.go!("/resources/deployments?ns=shop"); });
    await tick();
    expect(useAppStore.getState().currentNamespace).toBe("shop");
    await act(async () => { await nav.go!(-1); });
    await tick();
    expect(useAppStore.getState().currentNamespace).toBe("all");
    expect(at.url).toBe("/resources/pods?ns=all");
  });

  it("opens a link's namespace", () => {
    useAppStore.setState({ currentNamespace: "shop" });
    renderAt("/timeline?ns=blog");
    expect(useAppStore.getState().currentNamespace).toBe("blog");
    expect(at.url).toBe("/timeline?ns=blog");
  });

  it("keeps a link's namespace when the UI moves to the server's cluster", async () => {
    // The browser remembered another cluster; the server's is prod. The
    // link names no cluster, so its namespace is for prod's, not prod's
    // saved one, and the page lists it from the start.
    contextsState.names = ["dev", "prod"];
    contextsState.current = "prod";
    useAppStore.setState({ currentContext: "dev", currentNamespace: "all", namespaceByContext: { dev: "blog", prod: "kube-system" } });
    renderAt("/timeline?ns=shop");
    expect(useAppStore.getState().currentNamespace).toBe("shop");
    await tick();
    act(() => useAppStore.getState().setCurrentContext("prod"));
    await tick();
    expect(useAppStore.getState().currentNamespace).toBe("shop");
    expect(useAppStore.getState().namespaceByContext).toEqual({ dev: "blog", prod: "shop" });
    expect(at.url).toBe("/timeline?ns=shop&ctx=prod");
  });

  it("switches to a link's cluster first, then applies its namespace", async () => {
    contextsState.names = ["dev", "prod"];
    switchContextMock.mockImplementation(async (name: string) => {
      // Switching restores that cluster's last namespace.
      useAppStore.setState({ currentContext: name, currentNamespace: "kube-system" });
      return true;
    });
    renderAt("/timeline?ctx=prod&ns=shop");
    await tick();
    await tick();
    // Before any request of the page: nothing it read needs reading again, and the cluster opens on the link's namespace.
    expect(switchContextMock).toHaveBeenCalledWith("prod", expect.anything(), { namespace: "shop", opened: true });
    expect(useAppStore.getState().currentContext).toBe("prod");
    expect(useAppStore.getState().currentNamespace).toBe("shop");
    expect(at.url).toBe("/timeline?ctx=prod&ns=shop");
  });

  // ":po /web" put "/web" in ?ns=, and every page failed with "namespace "/web" is invalid", reloads included.
  it.each(["/web", "app=web", "@lab-down", "kg-apps web"])("leaves out a link's namespace that isn't a namespace name: %s", async (bad) => {
    useAppStore.setState({ currentNamespace: "shop", namespaceByContext: {} });
    renderAt(`/resources/pods?ns=${encodeURIComponent(bad)}`);
    await tick();
    expect(useAppStore.getState().currentNamespace).toBe("shop");
    expect(useAppStore.getState().namespaceByContext.dev).toBeUndefined();
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining(bad));
    expect(at.url).toBe("/resources/pods?ns=shop");
  });

  it("leaves out a namespace that isn't a namespace name from a link to another cluster", async () => {
    contextsState.names = ["dev", "prod"];
    switchContextMock.mockImplementation(async (name: string) => {
      useAppStore.setState({ currentContext: name, currentNamespace: "kube-system" });
      return true;
    });
    renderAt(`/timeline?ctx=prod&ns=${encodeURIComponent("app=web")}`);
    await tick();
    await tick();
    expect(useAppStore.getState().currentContext).toBe("prod");
    expect(useAppStore.getState().currentNamespace).toBe("kube-system");
  });

  it("says so when a link names a cluster you don't have", async () => {
    contextsState.names = ["dev", "staging"];
    renderAt("/timeline?ctx=prod");
    await tick();
    expect(switchContextMock).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalled();
    expect(useAppStore.getState().isSwitchingContext).toBe(false);
    expect(at.url).toBe("/timeline?ctx=dev&ns=all");
  });

  it("says it is switching to a link's cluster until the cluster list is in, instead of showing the remembered one", async () => {
    contextsState.names = [];
    switchContextMock.mockResolvedValue(true);
    const { rerender } = renderAt("/?ctx=prod");
    expect(useAppStore.getState()).toMatchObject({ isSwitchingContext: true, switchingContextName: "prod" });
    expect(switchContextMock).not.toHaveBeenCalled();
    contextsState.names = ["dev", "prod"];
    contextsState.current = "dev";
    rerender(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/?ctx=prod"]}><Probe /></MemoryRouter></QueryClientProvider>);
    await tick();
    expect(switchContextMock).toHaveBeenCalledWith("prod", expect.anything(), { namespace: undefined, opened: true });
  });

  // KubeGlass writes ctx= into every address, so copied links have it.
  it("applies a link's namespace when its cluster is already the one shown", async () => {
    contextsState.names = ["dev", "prod"];
    contextsState.current = "prod";
    useAppStore.setState({ currentContext: "prod", currentNamespace: "all" });
    renderAt("/timeline?ns=shop&ctx=prod");
    await tick();
    expect(switchContextMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().currentNamespace).toBe("shop");
    expect(at.url).toBe("/timeline?ns=shop&ctx=prod");
  });

  it("shows a link's cluster without switching when it is already the server's", async () => {
    contextsState.names = ["dev", "prod"];
    contextsState.current = "prod";
    useAppStore.setState({ currentContext: "dev" });
    renderAt("/?ctx=prod");
    await tick();
    expect(switchContextMock).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ currentContext: "prod", isSwitchingContext: false });
  });

  // The app's basename ends in a slash (routerBasename); the address bar is
  // compared without it either way.
  it.each([
    ["a list", "/kubeglass/", "/kubeglass/resources/pods", "/kubeglass/resources/pods?ns=shop"],
    ["the Overview", "/kubeglass/", "/kubeglass/", "/kubeglass/?ns=shop"],
    ["the Overview, basename without a slash", "/kubeglass", "/kubeglass/", "/kubeglass?ns=shop"],
  ])("writes the address bar under a base path, on %s", async (_page, basename, from, want) => {
    useAppStore.setState({ currentNamespace: "shop" });
    window.history.replaceState(null, "", from);
    const router = createBrowserRouter([{ path: "*", element: <Probe /> }], { basename });
    const view = render(<QueryClientProvider client={new QueryClient()}><RouterProvider router={router} /></QueryClientProvider>);
    await tick();
    await tick();
    expect(`${window.location.pathname}${window.location.search}`).toBe(want);
    view.unmount();
    router.dispose();
    window.history.replaceState(null, "", "/");
  });
});

describe("scopedSearch", () => {
  it("keeps detail pages free of the namespace, which is in their path", () => {
    expect(scopedSearch("?tab=logs", { ctx: "dev", ns: "shop", multipleClusters: true, detailPage: true })).toBe("?tab=logs&ctx=dev");
  });
});

describe("namespaceInPath", () => {
  it("knows object and application pages, and not lists", () => {
    expect(namespaceInPath("/resources/pods/shop/web-1")).toBe(true);
    expect(namespaceInPath("/apps/shop/web")).toBe(true);
    expect(namespaceInPath("/apps")).toBe(false);
    expect(namespaceInPath("/resources/pods")).toBe(false);
    expect(namespaceInPath("/resources/nodes/node-1")).toBe(false);
  });
});
