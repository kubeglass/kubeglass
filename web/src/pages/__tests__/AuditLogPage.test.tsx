// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/hooks/cluster/useHubContext", () => ({ useIsInsideHub: () => true }));
const responsive = vi.hoisted(() => ({ isMobile: false }));
vi.mock("@/hooks/ui/useIsMobile", () => ({ useIsMobile: () => responsive.isMobile }));

import { SERVER_SEARCH_DELAY_MS } from "@/hooks/useDraftSearchParam";
import { I18nProvider } from "@/i18n";
import { useAppStore } from "@/stores/appStore";

import AuditLogPage, { ResultBadge } from "../govern/AuditLogPage";

interface Params { params?: Record<string, string> }

const event = (seq: number, over: Record<string, unknown> = {}) => ({
  seq, timestamp: "2026-10-14T10:00:00Z", UserID: "jane", Action: "scale", Resource: "deployments", Name: `web-${seq}`, Namespace: "shop", Result: "success", ...over,
});

function renderPage(path = "/timeline?tab=audit") {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>
        <AuditLogPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const lastParams = () => (api.get.mock.calls.filter((c) => c[0] === "/api/v1/audit/events").at(-1)?.[1] as Params | undefined)?.params ?? {};

describe("ResultBadge", () => {
  // A Helm operation in the background has a record when it starts, and
  // one for its end; KubeGlass stopping first leaves the end unknown.
  it("names the start of a background operation and an end KubeGlass didn't see", () => {
    render(<><ResultBadge result="accepted" /><ResultBadge result="unknown" /><ResultBadge result="failure" /></>);
    expect(screen.getByText("Started")).toBeInTheDocument();
    expect(screen.getByText("Outcome unknown")).toBeInTheDocument();
    expect(screen.getAllByText("Failure")).toHaveLength(1);
  });
});

describe("AuditLogPage", () => {
  beforeEach(() => { api.get.mockReset(); });
  // jsdom lays nothing out; give elements a size so the virtual list renders rows.
  const sizes = { offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"), offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth") };
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 800 });
    // The virtualizer reads the scroller's client height.
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 1200 });
  });
  afterAll(() => {
    if (sizes.offsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", sizes.offsetHeight);
    Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
    if (sizes.offsetWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", sizes.offsetWidth);
  });

  // The server sends the newest that match and how many match in all; the
  // page says so, and pages back through the older ones.
  it("says how many events match, and shows the older ones on request", async () => {
    api.get.mockImplementation(async (_path: string, opts?: Params) => (opts?.params?.before
      ? { events: [event(1), event(2), event(3)], total: 3 }
      : { events: [event(4), event(5)], total: 5 }));
    renderPage();
    expect(await screen.findByText("Showing the newest 2 of 5 events.")).toBeInTheDocument();
    expect(screen.getByText("shop/web-5")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show older events" }));
    expect(await screen.findByText("shop/web-1")).toBeInTheDocument();
    expect(lastParams()).toMatchObject({ limit: "200", before: "4" });
    expect(screen.queryByText(/Showing the newest/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show older events" })).not.toBeInTheDocument();
    expect(screen.getByText("5 events")).toBeInTheDocument();
  });

  // One log holds every cluster's changes, and the tab sits in this
  // cluster's Timeline: each row names its cluster, and the list starts
  // on this cluster's, with All clusters a pick away.
  it("names each event's cluster, and starts on the current cluster's", async () => {
    useAppStore.setState({ currentContext: "prod" });
    api.get.mockImplementation(async (path: string) => (path === "/api/v1/contexts"
      ? { data: [{ name: "prod", cluster: "prod", isCurrent: true }, { name: "staging", cluster: "staging", isCurrent: false }] }
      : { events: [event(1, { Context: "staging" }), event(2, { Context: "", Resource: "settings", Name: "", Namespace: "" })], total: 2 }));
    renderPage();
    const list = await screen.findByRole("list", { name: "Audit log events" });
    expect(await within(list).findByText("staging")).toBeInTheDocument();
    // A change to KubeGlass itself is on no cluster.
    expect(within(list).getByText(/not to a cluster/)).toHaveClass("sr-only");
    expect(lastParams()).toMatchObject({ context: "prod" });
    const select = screen.getByRole("combobox", { name: "Filter by cluster" });
    expect(select).toHaveValue("prod");
    fireEvent.change(select, { target: { value: "all" } });
    await waitFor(() => expect(lastParams()).not.toHaveProperty("context"));
    fireEvent.change(select, { target: { value: "staging" } });
    await waitFor(() => expect(lastParams()).toMatchObject({ context: "staging" }));
  });

  // EKS contexts share a long start and differ at the end; a name given
  // to a cluster is the one the cluster switcher shows.
  it("keeps clusters whose names differ at the end apart, by the names given them", async () => {
    const prod = "arn:aws:eks:us-east-1:123456789012:cluster/payments-prod";
    const staging = "arn:aws:eks:us-east-1:123456789012:cluster/payments-staging";
    const named = "arn:aws:eks:eu-west-1:123456789012:cluster/payments-eu";
    useAppStore.setState({ clusterMarks: { [named]: { displayName: "Payments EU" } } });
    try {
      api.get.mockImplementation(async (path: string) => (path === "/api/v1/contexts"
        ? { data: [prod, staging, named].map((name) => ({ name, cluster: name, isCurrent: false })) }
        : { events: [event(1, { Context: prod }), event(2, { Context: staging }), event(3, { Context: named })], total: 3 }));
      renderPage("/timeline?tab=audit&cluster=all");
      const list = await screen.findByRole("list", { name: "Audit log events" });
      await within(list).findByText("Payments EU");
      // A name cut for want of room keeps its end in sight.
      const ends = [...list.querySelectorAll("[data-mt] > [aria-hidden]:last-child")].map((e) => e.textContent);
      expect(ends.sort()).toEqual(["-prod", "-staging"]);
      for (const context of [prod, staging, named]) expect(within(list).getByTitle(context)).toBeInTheDocument();
      const options = within(screen.getByRole("combobox", { name: "Filter by cluster" })).getAllByRole("option");
      expect(options.find((o) => o.getAttribute("value") === named)).toHaveTextContent("Payments EU");
    } finally {
      useAppStore.setState({ clusterMarks: {} });
    }
  });

  // A pod's name differs from its siblings' at the end, in its hash: cut
  // for want of room, the object keeps its end in sight, as the cluster does.
  it("keeps objects whose names differ at the end apart", async () => {
    api.get.mockResolvedValue({ events: [
      event(1, { Action: "delete", Resource: "pods", Namespace: "production", Name: "notification-svc-8f7e9c6d4b-abc12" }),
      event(2, { Action: "delete", Resource: "pods", Namespace: "production", Name: "notification-svc-8f7e9c6d4b-kl012" }),
    ], total: 2 });
    renderPage();
    const list = await screen.findByRole("list", { name: "Audit log events" });
    const cell = await within(list).findByTitle("production/notification-svc-8f7e9c6d4b-abc12");
    expect(cell.querySelector("[data-mt] > [aria-hidden]:last-child")?.textContent).toBe("-abc12");
    const other = within(list).getByTitle("production/notification-svc-8f7e9c6d4b-kl012");
    expect(other.querySelector("[data-mt] > [aria-hidden]:last-child")?.textContent).toBe("-kl012");
  });

  // The cluster authorized a change made with Act As for the identity it
  // was made as; the row names both, and events from before say only who.
  // An email address fills the column, so whom they acted as has a line of
  // its own rather than being cut off after it.
  it("names the identity a change was made as with Act As", async () => {
    api.get.mockResolvedValue({ events: [event(1), event(2, { UserID: "alice@shopkube.io", ActAsUser: "bob", ActAsGroups: ["developers"] })], total: 2 });
    renderPage();
    const list = await screen.findByRole("list", { name: "Audit log events" });
    const cell = await within(list).findByTitle("alice@shopkube.io as bob");
    expect(cell).toHaveTextContent("alice@shopkube.io as bob");
    // Users differ at the end too (…:argocd-application-controller,
    // …:argocd-applicationset-controller), and a cut at either end or in the
    // middle of a 9rem column loses that: the names wrap.
    for (const line of [within(cell).getByText("alice@shopkube.io"), within(cell).getByText("as bob")]) {
      expect(line).toHaveClass("block", "whitespace-normal", "break-words");
      expect(line).not.toHaveClass("truncate");
    }
    // A service account's name wraps after its colons, where it reads well, and an email before its @.
    expect(within(cell).getByText("alice@shopkube.io").innerHTML).toBe("alice<wbr>@shopkube.io");
    expect(within(list).getByText("jane")).toBeInTheDocument();
    fireEvent.click(cell);
    // In sentence case, as the menu's Act as… is.
    expect(within(list).getByText("Acted as:").parentElement).toHaveTextContent("Acted as: bob");
    expect(within(list).getByText("Acted as groups:").parentElement).toHaveTextContent("Acted as groups: developers");
  });

  it("wraps a service account's name after its colons", async () => {
    const sa = "system:serviceaccount:argocd:argocd-applicationset-controller";
    api.get.mockResolvedValue({ events: [event(1, { UserID: sa })], total: 1 });
    renderPage();
    const list = await screen.findByRole("list", { name: "Audit log events" });
    const cell = await within(list).findByTitle(sa);
    expect(cell).toHaveTextContent(sa);
    expect(cell.firstElementChild!.innerHTML).toBe("system:<wbr>serviceaccount:<wbr>argocd:<wbr>argocd-applicationset-controller");
  });

  // Seven columns don't fit a phone, and scrolling sideways hid who and
  // whether it worked; each row stacks them, the user and result first.
  it("stacks each row on a phone, the user and result first", async () => {
    responsive.isMobile = true;
    try {
      api.get.mockResolvedValue({ events: [event(1, { UserID: "alice@shopkube.io", ActAsUser: "bob", Context: "prod" })], total: 1 });
      renderPage("/timeline?tab=audit&cluster=all");
      const list = await screen.findByRole("list", { name: "Audit log events" });
      const row = await within(list).findByRole("button", { expanded: false });
      const lines = [...row.children].map((c) => c.textContent);
      expect(lines).toHaveLength(3);
      expect(lines[0]).toBe("alice@shopkube.io as bobSuccess");
      expect(lines[1]).toBe("Scaleshop/web-1");
      // Beside a long name the badge keeps its width; it lost the end of "Delete".
      expect(within(row).getByText("Scale")).toHaveClass("shrink-0");
      expect(lines[2]).toContain("prod");
      expect(screen.queryByText("Duration")).toBeNull();
      expect(list.closest("[class*='min-w-[']")).toBeNull();
    } finally {
      responsive.isMobile = false;
    }
  });

  // The filters offer every action the server records, KubeGlass's own
  // included, in words, and the results in the words the rows use.
  it("offers every recorded action and result in words", async () => {
    api.get.mockResolvedValue({ events: [event(1, { Action: "apply_yaml" }), event(2, { Action: "port_forward", Result: "denied" })], total: 2 });
    renderPage();
    const list = await screen.findByRole("list", { name: "Audit log events" });
    expect(await within(list).findByText("Apply YAML")).toBeInTheDocument();
    expect(within(list).getByText("Port forward")).toBeInTheDocument();
    const actions = within(screen.getByRole("combobox", { name: "Filter by action" })).getAllByRole("option");
    expect(actions.map((o) => o.getAttribute("value"))).toEqual(expect.arrayContaining(["revert", "upload_check", "apply_yaml"]));
    expect(actions.map((o) => o.getAttribute("value"))).not.toContain("cross_cluster_diff");
    expect(actions.find((o) => o.getAttribute("value") === "revert")).toHaveTextContent("Revert");
    expect(actions.find((o) => o.getAttribute("value") === "cancel_drain")).toHaveTextContent("Cancel drain");
  });

  // The box follows the address, as when the command palette opens the
  // tab without a search, and the server is asked once typing rests.
  it("follows the address, and asks once typing rests", async () => {
    api.get.mockImplementation(async (_path: string, opts?: Params) => {
      const q = opts?.params?.q;
      const all = [event(1, { UserID: "jane" }), event(2, { UserID: "bob" })];
      const events = q ? all.filter((e) => e.UserID.includes(q)) : all;
      return { events, total: events.length };
    });
    const router = createMemoryRouter([{ path: "/timeline", element: <AuditLogPage /> }], { initialEntries: ["/timeline?tab=audit&q=jane"] });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const box = await screen.findByRole("searchbox", { name: /user or resource/i });
    expect(box).toHaveValue("jane");
    await act(() => router.navigate("/timeline?tab=audit"));
    expect(box).toHaveValue("");
    await waitFor(() => expect(lastParams()).not.toHaveProperty("q"));

    const before = api.get.mock.calls.length;
    for (const v of ["b", "bo", "bob"]) fireEvent.change(box, { target: { value: v } });
    await waitFor(() => expect(lastParams()).toMatchObject({ q: "bob" }));
    const asked = api.get.mock.calls.slice(before).filter((c) => c[0] === "/api/v1/audit/events").map((c) => (c[1] as Params).params?.q);
    expect(asked).toEqual(["bob"]);
  });

  /**
   * Types "jane" a key every gap ms on a fake clock, so a busy machine can't
   * stretch a gap past the search delay, and returns the searches it asked
   * for meanwhile.
   */
  async function typeJane(gap: number): Promise<(string | undefined)[]> {
    api.get.mockResolvedValue({ events: [], total: 0 });
    renderPage("/timeline?tab=audit&cluster=all");
    const box = await screen.findByRole("searchbox");
    await waitFor(() => expect(lastParams()).toMatchObject({ limit: "200" }));
    const before = api.get.mock.calls.length;
    // Only the timeouts: react-query reads the real Date.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let typed = "";
      for (const key of "jane") {
        typed += key;
        fireEvent.change(box, { target: { value: typed } });
        await act(() => vi.advanceTimersByTimeAsync(gap));
      }
      await act(() => vi.advanceTimersByTimeAsync(SERVER_SEARCH_DELAY_MS));
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => expect(lastParams()).toMatchObject({ q: "jane" }));
    return api.get.mock.calls.slice(before).filter((c) => c[0] === "/api/v1/audit/events").map((c) => (c[1] as Params).params?.q);
  }

  // People type a key every 200 to 300 ms; a word is one request.
  it.each([SERVER_SEARCH_DELAY_MS - 200, SERVER_SEARCH_DELAY_MS - 100])("asks once for a word typed %i ms a key", async (gap) => {
    expect(await typeJane(gap)).toEqual(["jane"]);
  });

  // The clock above is the one the search waits on: a pause longer than its delay asks at each key.
  it("asks at each key for a word typed slower than the search waits", async () => {
    expect(await typeJane(SERVER_SEARCH_DELAY_MS + 50)).toEqual(["j", "ja", "jan", "jane"]);
  });

  // The count says what changed; the list itself isn't read out at each refresh.
  it("announces the count, not every row", async () => {
    api.get.mockResolvedValue({ events: [event(1)], total: 1 });
    renderPage();
    const list = await screen.findByRole("list", { name: "Audit log events" });
    expect(list.closest("[aria-live]")).toBeNull();
    expect(await screen.findByRole("status")).toHaveTextContent("1 event");
  });

  // Nothing under a filter is nothing that matches, not an empty log.
  it("says no events match the filters, with a way to clear them", async () => {
    api.get.mockImplementation(async (_path: string, opts?: Params) => (opts?.params?.action || opts?.params?.q
      ? { events: [], total: 0 }
      : { events: [event(1)], total: 1 }));
    renderPage("/timeline?tab=audit&action=delete&q=jane&cluster=all");
    expect(await screen.findByText("No audit events match these filters")).toBeInTheDocument();
    expect(screen.queryByText("No audit events yet")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    // The button goes with the empty state; focus goes to the search box, not the page.
    expect(screen.getByRole("searchbox")).toHaveFocus();
    expect(await screen.findByText("shop/web-1")).toBeInTheDocument();
    expect(lastParams()).not.toHaveProperty("action");
    expect(lastParams()).not.toHaveProperty("q");
  });

  // An event on another cluster isn't hidden without a word: the message
  // says which cluster was searched, and Clear filters goes back to the
  // current cluster's, from another cluster's too.
  it.each([
    ["the current cluster", "", "prod"],
    ["another cluster", "&cluster=staging", "staging"],
  ])("names the cluster when nothing on %s matches, and clears the cluster too", async (_what, param, cluster) => {
    useAppStore.setState({ currentContext: "prod" });
    api.get.mockImplementation(async (path: string, opts?: Params) => (path === "/api/v1/contexts"
      ? { data: [{ name: "prod", cluster: "prod", isCurrent: true }, { name: "staging", cluster: "staging", isCurrent: false }] }
      : opts?.params?.q ? { events: [], total: 0 } : { events: [event(1, { Context: "prod" })], total: 1 }));
    renderPage(`/timeline?tab=audit&q=jane${param}`);
    expect(await screen.findByText(`No audit events on ${cluster} match these filters`)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("shop/web-1")).toBeInTheDocument();
    expect(lastParams()).not.toHaveProperty("q");
    expect(lastParams()).toMatchObject({ context: "prod" });
    expect(screen.getByRole("combobox", { name: "Filter by cluster" })).toHaveValue("prod");
  });

  it("says when the current cluster has no events, with a way to see every cluster's", async () => {
    useAppStore.setState({ currentContext: "prod" });
    api.get.mockImplementation(async (_path: string, opts?: Params) => (opts?.params?.context
      ? { events: [], total: 0 }
      : { events: [event(1, { Context: "staging" })], total: 1 }));
    renderPage();
    expect(await screen.findByText("No audit events on prod")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "All clusters" }));
    expect(screen.getByRole("combobox", { name: "Filter by cluster" })).toHaveFocus();
    expect(await screen.findByText("shop/web-1")).toBeInTheDocument();
  });

  // Last: the language stays German for what renders after it.
  it("names the results in the filter as the rows do, in the user's language", async () => {
    api.get.mockResolvedValue({ events: [event(1, { Result: "denied" })], total: 1 });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nProvider locale="de">
          <MemoryRouter initialEntries={["/timeline?tab=audit"]}>
            <AuditLogPage />
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    );
    const list = await screen.findByRole("list", { name: "Audit-Log-Ereignisse" });
    expect(await within(list).findByText("Verweigert")).toBeInTheDocument();
    const results = within(screen.getByRole("combobox", { name: "Nach Ergebnis filtern" })).getAllByRole("option").map((o) => o.textContent);
    expect(results).toEqual(["Alle Ergebnisse", "Erfolg", "Fehlschlag", "Verweigert", "Gestartet", "Ergebnis unbekannt"]);
  });
});
