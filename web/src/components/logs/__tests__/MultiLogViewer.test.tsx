// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { SourceStatus, StreamLogEntry } from "@/hooks/observability/useLogStream";
import type * as Api from "@/lib/api";
import { useTerminalStore } from "@/stores/terminalStore";

const line: StreamLogEntry = { id: 1, at: Date.parse("2026-10-05T22:00:00Z"), level: "INFO", levelKnown: true, message: "INFO doomed line 1", isJson: false, podName: "doomed", containerName: "app" };
const status: SourceStatus = { source: { pods: "doomed", container: "app", follow: true }, phase: "open", lost: false, problems: [], answered: true };
const stream = vi.hoisted(() => ({ problems: [] as Array<{ pod?: string; container?: string; message: string }> }));
vi.mock("@/hooks/observability/useLogStream", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useLogStream: () => ({ logs: [line], statuses: [{ ...status, problems: stream.problems }], reconnect: () => {} }),
}));

const api = vi.hoisted(() => ({ gone: false, containers: ["app"] }));
vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof Api>();
  return {
    ...real,
    isDemoMode: () => false,
    apiClient: {
      ...real.apiClient,
      get: () => (api.gone
        ? Promise.reject(new real.ApiError(404, "Not Found", { error: "not_found", message: 'pods "doomed" not found' }))
        : Promise.resolve({ data: { metadata: { name: "doomed" }, spec: { containers: api.containers.map((name) => ({ name })) }, status: { containerStatuses: api.containers.map((name) => ({ name, state: { running: {} } })) } } })),
    },
  };
});

import { useDetailKeys } from "@/components/detail/detailKeys";

import { MultiLogViewer } from "../MultiLogViewer";

describe("MultiLogViewer", () => {
  it("keeps a deleted pod's lines and says the pod is gone", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MemoryRouter><MultiLogViewer namespace="shop" podName="doomed" /></MemoryRouter></QueryClientProvider>);
    // jsdom lays out no rows; the header counts the line.
    expect(await screen.findByText("1 line")).toBeInTheDocument();
    expect(screen.queryByText("Pod doomed no longer exists.")).not.toBeInTheDocument();

    api.gone = true;
    await act(async () => { await client.refetchQueries(); });
    expect(await screen.findByText("Pod doomed no longer exists.")).toBeInTheDocument();
    expect(screen.getByText("1 line")).toBeInTheDocument();
  });

  it("says it once when the stream says so too", async () => {
    api.gone = false;
    stream.problems = [{ pod: "doomed", container: "app", message: 'Log stream stopped (non-retriable): failed to open log stream for pod shop/doomed: pods "doomed" not found' }];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MemoryRouter><MultiLogViewer namespace="shop" podName="doomed" /></MemoryRouter></QueryClientProvider>);
    expect(await screen.findByText("Pod doomed no longer exists.")).toBeInTheDocument();
    api.gone = true;
    // The refetch's error reaches the viewer a moment after the promise.
    await act(async () => { await client.refetchQueries(); await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.getAllByText("Pod doomed no longer exists.")).toHaveLength(1);
  });

  it("opens the same logs in the dock", async () => {
    api.gone = false;
    stream.problems = [];
    useTerminalStore.setState({ sessions: [], activeSessionId: null, isPanelOpen: false });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/x?container=app"]}><MultiLogViewer namespace="shop" podName="doomed" /></MemoryRouter></QueryClientProvider>);
    fireEvent.click((await screen.findAllByRole("button", { name: "Open in the dock" }))[0]!);
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({ type: "pod-logs", namespace: "shop", pod: "doomed", container: "app" });
    expect(useTerminalStore.getState().isPanelOpen).toBe(true);
    useTerminalStore.setState({ sessions: [], activeSessionId: null, isPanelOpen: false });
  });

  it("keeps the filter and the range in the address, and opens with them on a reload", async () => {
    api.gone = false;
    stream.problems = [];
    let search = "";
    function Where() {
      search = useLocation().search;
      return null;
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const show = (at: string) => render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[at]}><MultiLogViewer namespace="shop" podName="doomed" /><Where /></MemoryRouter>
      </QueryClientProvider>,
    );
    const first = show("/resources/pods/shop/doomed?tab=logs");
    const range = (await screen.findAllByRole("combobox", { name: "Time range" }))[0]!;
    fireEvent.change(range, { target: { value: "tail:1000" } });
    fireEvent.click(screen.getAllByRole("button", { name: /^Filter/ })[0]!);
    fireEvent.change(screen.getByRole("textbox", { name: "Filter logs…" }), { target: { value: "doomed" } });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(new URLSearchParams(search).get("lines")).toBe("1000");
    expect(new URLSearchParams(search).get("filter")).toBe("doomed");
    expect(new URLSearchParams(search).get("tab")).toBe("logs");
    first.unmount();

    // A reload, or the link copied: the same view.
    show(`/resources/pods/shop/doomed${search}`);
    expect((await screen.findAllByRole("combobox", { name: "Time range" }))[0]).toHaveValue("tail:1000");
    expect(screen.getByRole("textbox", { name: "Filter logs…" })).toHaveValue("doomed");
  });
});

describe("MultiLogViewer's Add container", () => {
  const up = vi.fn();
  const handlers = { up };
  function Page() {
    useDetailKeys(true, handlers);
    return <MultiLogViewer namespace="shop" podName="doomed" />;
  }

  it("is a menu that Escape and a click outside close, the page staying where it is", async () => {
    api.gone = false;
    stream.problems = [];
    api.containers = ["app", "proxy", "metrics"];
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><Page /></MemoryRouter></QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Side by side" }));
    const add = screen.getByRole("button", { name: /Add container/ });
    fireEvent.click(add);
    expect(screen.getByRole("menuitem", { name: "metrics" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "metrics" }), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(up).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(add);
    fireEvent.click(add);
    fireEvent.mouseDown(document.body);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    api.containers = ["app"];
  });
});
