// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Unsaved changes in the values editor ask before the page goes elsewhere,
 * as the YAML tab's edits do: a tab, a page key, a link or Esc dropped them
 * without a word. Route changes ask through the app's blocker
 * (useLeaveBlocker), so the page is drawn in a data router with it, as App
 * draws it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { createMemoryRouter, createRoutesFromElements, Link, Outlet, Route, RouterProvider, useLocation, useNavigate } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PermissionCheck } from "@/types";

const configMap = {
  apiVersion: "v1",
  kind: "ConfigMap",
  metadata: { name: "app", namespace: "shop", uid: "c1", resourceVersion: "3" },
  data: { LOG_LEVEL: "info" },
};

const { api, confirm } = vi.hoisted(() => ({
  api: {
    get: vi.fn((url: string): Promise<unknown> => {
      if (url.includes("/authz/whoami")) return Promise.resolve({ data: { user: "bob", groups: [] } });
      if (url.includes("configmaps/app")) return Promise.resolve({ data: configMap });
      return new Promise(() => {});
    }),
    post: vi.fn((url: string, body: { checks?: PermissionCheck[] }) =>
      Promise.resolve(url.includes("/authz/can-i") ? { data: { user: "bob", results: (body.checks ?? []).map((c) => ({ ...c, allowed: true })) } } : {})),
    put: vi.fn(),
  },
  confirm: vi.fn(),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirm }));
// A textarea stands in for Monaco.
vi.mock("@/components/editor/lazyMonaco", () => ({
  MonacoEditor: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <textarea aria-label="editor" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
  DiffEditor: () => null,
}));

import { useLeaveBlocker } from "@/hooks/ui/useLeaveBlocker";
import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { switchContext } from "@/lib/context";
import { leaveLosses } from "@/lib/leave-guard";
import { useAppStore } from "@/stores/appStore";

import { ResourceDetailPage } from "../ResourceDetailPage";

const at = { search: "", path: "" };
function Where() {
  const loc = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    at.search = loc.search;
    at.path = loc.pathname;
  });
  return (
    <>
      <Link to="/resources/pods">Pods</Link>
      <Link to="/resources/configmaps/shop/app?tab=yaml&ctx=mk">On mk</Link>
      <Link to="/resources/configmaps/shop/app?tab=yaml">Same</Link>
      <Link to="/resources/configmaps/shop/app?tab=yaml&view=edit">Editor</Link>
      <Link to="/resources/configmaps/shop/app?tab=yaml&view=describe">Describe</Link>
      {/* As the palette, a go-to key or an extension's hotkey goes: from outside the page. */}
      <button type="button" onClick={() => void navigate("/resources/secrets")}>Go to Secrets</button>
    </>
  );
}

/** The app's blocker, as App has it, around the page. */
function Blocking() {
  useLeaveBlocker();
  return <Outlet />;
}

/** The ConfigMap's page at entries[index], the pages before and after it showing only Where. */
function renderPage(entries: string[], index = entries.length - 1) {
  const configMaps = currentRegistry().resolve("configmaps")!;
  const router = createMemoryRouter(createRoutesFromElements(
    <Route element={<Blocking />}>
      <Route path="/resources/configmaps/shop/app" element={<><ResourceDetailPage route={detailRoute(configMaps, "shop", "app")} /><Where /></>} />
      <Route path="*" element={<Where />} />
    </Route>,
  ), { initialEntries: entries, initialIndex: index });
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { ...view, router };
}

async function editValue() {
  renderPage(["/resources/configmaps/shop/app"]);
  fireEvent.click(await screen.findByRole("button", { name: "Edit values" }));
  fireEvent.change(await screen.findByRole("textbox", { name: "Value of LOG_LEVEL" }), { target: { value: "debug" } });
  // The focus on one of the editor's buttons, where page keys act.
  screen.getByRole("button", { name: "Add key" }).focus();
}

const asked = () => confirm.mock.calls.map(([o]) => (o as { title: string }).title);

describe("ResourceDetailPage with unsaved values", () => {
  beforeEach(() => {
    confirm.mockReset();
    confirm.mockResolvedValue(false);
  });

  it("asks before another tab, and stays when told to", async () => {
    await editValue();
    fireEvent.click(screen.getByRole("tab", { name: "YAML" }));
    await waitFor(() => expect(asked()).toEqual(["Discard your changes to the values?"]));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ description: "Your changes to app aren't applied yet. Leaving the values editor drops them." }));
    expect(at.search).toBe("");
    expect(screen.getByRole("textbox", { name: "Value of LOG_LEVEL" })).toHaveValue("debug");
  });

  it("asks before a page key changes the tab, and goes once told to", async () => {
    confirm.mockResolvedValue(true);
    await editValue();
    fireEvent.keyDown(screen.getByRole("button", { name: "Add key" }), { key: "y" });
    await waitFor(() => expect(at.search).toBe("?tab=yaml"));
    expect(asked()).toEqual(["Discard your changes to the values?"]);
  });

  it("asks before Backspace goes up to the list, and before a link", async () => {
    await editValue();
    fireEvent.keyDown(screen.getByRole("button", { name: "Add key" }), { key: "Backspace" });
    await waitFor(() => expect(asked()).toHaveLength(1));
    expect(at.path).toBe("/resources/configmaps/shop/app");
    await act(async () => {
      fireEvent.click(screen.getByRole("link", { name: "Pods" }));
      await Promise.resolve();
    });
    expect(asked()).toHaveLength(2);
    expect(at.path).toBe("/resources/configmaps/shop/app");
    expect(screen.getByRole("textbox", { name: "Value of LOG_LEVEL" })).toHaveValue("debug");
  });

  it("asks once before a navigate() from elsewhere in the app, and goes once told to", async () => {
    confirm.mockResolvedValue(true);
    await editValue();
    fireEvent.click(screen.getByRole("button", { name: "Go to Secrets" }));
    await waitFor(() => expect(at.path).toBe("/resources/secrets"));
    expect(asked()).toEqual(["Discard your changes to the values?"]);
  });

  it("doesn't ask once the values are as they were", async () => {
    await editValue();
    fireEvent.change(screen.getByRole("textbox", { name: "Value of LOG_LEVEL" }), { target: { value: "info" } });
    fireEvent.click(screen.getByRole("tab", { name: "Events" }));
    await waitFor(() => expect(at.search).toBe("?tab=events"));
    expect(confirm).not.toHaveBeenCalled();
  });
});

/**
 * The page's unsaved work is kept for the whole app (lib/leave-guard): a
 * cluster switch, or a link to the object on another cluster, closes the
 * page, and asked nothing.
 */
describe("ResourceDetailPage with unsaved YAML edits", () => {
  beforeEach(() => {
    confirm.mockReset();
    confirm.mockResolvedValue(false);
    api.put.mockReset();
    useAppStore.setState({ currentContext: "colima", isSwitchingContext: false });
  });

  async function editYaml(entries = ["/resources/configmaps/shop/app?tab=yaml"], index?: number) {
    const view = renderPage(entries, index);
    const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "editor" });
    fireEvent.change(editor, { target: { value: `${editor.value}# more\n` } });
    await waitFor(() => expect(leaveLosses()).toHaveLength(1));
    return view;
  }

  it("asks before a cluster switch, and switches nothing when told to stay", async () => {
    await editYaml();
    expect(await switchContext("mk", new QueryClient())).toBe(false);
    expect(asked()).toEqual(["Discard your YAML edits?"]);
    expect(api.put).not.toHaveBeenCalled();
    expect(useAppStore.getState().currentContext).toBe("colima");
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "editor" }).value).toContain("# more");
  });

  it("asks before a link to the object on another cluster, and not before one to the editor it is in", async () => {
    await editYaml();
    fireEvent.click(screen.getByRole("link", { name: "Same" }));
    expect(confirm).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("link", { name: "On mk" }));
      await Promise.resolve();
    });
    expect(asked()).toEqual(["Discard your YAML edits?"]);
    expect(at.search).toBe("?tab=yaml");
  });

  it("lets the page's guard decide about another view of the page: the editor's own keeps the edits, Describe asks", async () => {
    await editYaml();
    fireEvent.click(screen.getByRole("link", { name: "Editor" }));
    await waitFor(() => expect(at.search).toBe("?tab=yaml&view=edit"));
    expect(confirm).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("link", { name: "Describe" }));
      await Promise.resolve();
    });
    expect(asked()).toEqual(["Discard your YAML edits?"]);
    expect(at.search).toBe("?tab=yaml&view=edit");
  });

  it("asks before Back and Forward, and stays on the page with the edits when told to", async () => {
    const { router } = await editYaml(["/resources/configmaps", "/resources/configmaps/shop/app?tab=yaml", "/resources/secrets"], 1);
    await act(() => router.navigate(-1));
    await waitFor(() => expect(asked()).toEqual(["Discard your YAML edits?"]));
    await act(() => router.navigate(1));
    await waitFor(() => expect(asked()).toHaveLength(2));
    expect(router.state.location.pathname).toBe("/resources/configmaps/shop/app");
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "editor" }).value).toContain("# more");

    confirm.mockResolvedValue(true);
    await act(() => router.navigate(-1));
    await waitFor(() => expect(at.path).toBe("/resources/configmaps"));
    expect(asked()).toHaveLength(3);
    expect(leaveLosses()).toEqual([]);
  });

  it("asks before Esc goes up to the list, and stays when told to", async () => {
    await editYaml();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(asked()).toEqual(["Discard your YAML edits?"]));
    expect(at.path).toBe("/resources/configmaps/shop/app");
  });

  it("forgets the edits once the page is gone", async () => {
    const { unmount } = await editYaml();
    unmount();
    expect(leaveLosses()).toEqual([]);
  });
});

/**
 * In a pane, the page is where the page around it shows it: the same
 * object (?sel=) and, around a pane whose tabs have a parameter of their
 * own (an application's map, ?pane=), the same tab of that page.
 */
describe("ResourceDetailPage in a pane with unsaved YAML edits", () => {
  beforeEach(() => {
    confirm.mockReset();
    confirm.mockResolvedValue(false);
  });

  async function editInPane(path: string, entry: string, tabParam?: string) {
    const configMaps = currentRegistry().resolve("configmaps")!;
    const pane = { onClose: vi.fn(), widen: vi.fn(), fullHref: "/resources/configmaps/shop/app", tabParam };
    const router = createMemoryRouter(createRoutesFromElements(
      <Route element={<Blocking />}>
        <Route path={path} element={<ResourceDetailPage route={detailRoute(configMaps, "shop", "app")} pane={pane} />} />
        <Route path="*" element={null} />
      </Route>,
    ), { initialEntries: [entry] });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "editor" });
    fireEvent.change(editor, { target: { value: `${editor.value}# more\n` } });
    await waitFor(() => expect(leaveLosses()).toHaveLength(1));
    return router;
  }
  const search = (router: { state: { location: { search: string } } }) => router.state.location.search;

  it("beside a list, keeps the edits while the list's own filter changes, and asks before another object", async () => {
    const router = await editInPane("/resources/configmaps", "/resources/configmaps?sel=shop/app&tab=yaml");
    await act(() => router.navigate("/resources/configmaps?sel=shop/app&tab=yaml&q=app"));
    expect(search(router)).toBe("?sel=shop/app&tab=yaml&q=app");
    expect(confirm).not.toHaveBeenCalled();
    await act(() => router.navigate("/resources/configmaps?sel=shop/other&tab=yaml"));
    await waitFor(() => expect(asked()).toEqual(["Discard your YAML edits?"]));
    expect(search(router)).toBe("?sel=shop/app&tab=yaml&q=app");
  });

  it("on an application's map, asks before another of the application's tabs, and not before another view of the editor", async () => {
    const router = await editInPane("/apps/shop/web", "/apps/shop/web?tab=map&sel=ConfigMap/shop/app&pane=yaml", "pane");
    await act(() => router.navigate("/apps/shop/web?tab=map&sel=ConfigMap/shop/app&pane=yaml&view=edit"));
    expect(confirm).not.toHaveBeenCalled();
    await act(() => router.navigate("/apps/shop/web?tab=overview&sel=ConfigMap/shop/app&pane=yaml&view=edit"));
    await waitFor(() => expect(asked()).toEqual(["Discard your YAML edits?"]));
    expect(search(router)).toBe("?tab=map&sel=ConfigMap/shop/app&pane=yaml&view=edit");
  });
});
