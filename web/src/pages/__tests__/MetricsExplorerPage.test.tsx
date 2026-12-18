// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, MemoryRouter, RouterProvider, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockUseQueryPresets = vi.fn();
const mockMutateAsync = vi.fn();

vi.mock("@/hooks/observability/usePromQuery", () => ({
  usePromQueryMutation: () => ({ mutateAsync: mockMutateAsync, isPending: false }),
  useQueryPresets: () => mockUseQueryPresets(),
}));

vi.mock("@/hooks/useQueryHistory", () => ({
  useQueryHistory: () => ({
    history: [],
    addEntry: vi.fn(),
    removeEntry: vi.fn(),
    clearHistory: vi.fn(),
  }),
}));

vi.mock("@/hooks/useFilterFocus", () => ({
  useFilterFocus: vi.fn(),
}));

vi.mock("@/hooks/ui/useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copied: false, copy: vi.fn() }),
}));

vi.mock("@/hooks/useTabSearchParam", () => ({
  useTabSearchParam: () => ["chart", vi.fn()],
}));

vi.mock("@/components/data-list/DataTable", () => ({
  DataTable: () => <div data-testid="resource-table" />,
}));

vi.mock("@/components/ui", () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...rest}>{children}</button>,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/stores/appStore", () => ({
  selectResolvedTheme: () => "light",
  useAppStore: (selector?: (state: { timeFormat: string }) => unknown) =>
    selector ? selector({ timeFormat: "24h" }) : { timeFormat: "24h" },
}));

vi.mock("@/lib/monaco-setup", () => ({
  ensureMonacoSetup: () => Promise.resolve(),
}));

vi.mock("@monaco-editor/react", () => ({
  default: ({ value, onChange }: { value: string; onChange?: (value: string) => void }) => (
    <textarea aria-label="PromQL editor" value={value} onChange={(event) => onChange?.(event.target.value)} />
  ),
}));

import { lowContrastBadges } from "@/lib/__tests__/theme-contrast";
import { ApiError } from "@/lib/api";
import MetricsExplorerPage from "@/pages/MetricsExplorerPage";

function Address() {
  return <output data-testid="address">{useLocation().search}</output>;
}

describe("MetricsExplorerPage", () => {
  beforeEach(() => {
    mockUseQueryPresets.mockReturnValue({
      // The server's English differs from the UI's on purpose: the UI's words win.
      data: [
        {
          id: "cluster-cpu-usage",
          name: "Cluster CPU Usage",
          description: "Track cluster CPU saturation",
          query: "sum(rate(container_cpu_usage_seconds_total[5m]))",
          category: "Cluster",
          type: "range",
          complexity: "basic",
          tags: ["cpu", "sre"],
        },
        {
          id: "api-request-latency-p99",
          name: "API Request Latency p99",
          description: "Track apiserver latency",
          query: "histogram_quantile(0.99, rate(apiserver_request_duration_seconds_bucket[5m]))",
          category: "API Server",
          type: "range",
          complexity: "advanced",
          tags: ["latency", "api"],
        },
        {
          name: "Etcd Watch Backlog",
          description: "Sent by a server without preset ids",
          query: "etcd_debugging_mvcc_pending_events_total",
          category: "etcd",
          type: "instant",
          complexity: "advanced",
          tags: ["sre"],
        },
      ],
    });
  });

  // The editor showed the address's ?query, which renders behind fast
  // typing: container_memory_working_set_bytes lost letters.
  it("keeps every letter typed in the editor, and writes the address once typing rests", async () => {
    const router = createMemoryRouter([{ path: "/monitoring", element: <><MetricsExplorerPage /><Address /></> }], { initialEntries: ["/monitoring?tab=query"] });
    render(<RouterProvider router={router} />);
    const editor = await screen.findByRole("textbox", { name: "PromQL editor" });
    vi.useFakeTimers();
    try {
      let text = "";
      for (const c of "up{job='api'}") {
        text += c;
        fireEvent.change(editor, { target: { value: text } });
        act(() => { vi.advanceTimersByTime(10); });
      }
      expect(editor).toHaveValue("up{job='api'}");
      expect(screen.getByTestId("address").textContent).not.toContain("query=");
      act(() => { vi.advanceTimersByTime(200); });
      expect(new URLSearchParams(screen.getByTestId("address").textContent ?? "").get("query")).toBe("up{job='api'}");
      expect(editor).toHaveValue("up{job='api'}");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the slash-focus key beside the query library search, not in its placeholder", async () => {
    render(
      <MemoryRouter>
        <MetricsExplorerPage />
      </MemoryRouter>,
    );

    const search = await screen.findByPlaceholderText("Search queries, categories and roles");
    expect(search.parentElement!.querySelector("kbd")).toHaveTextContent("/");
    expect(screen.getByRole("heading", { name: "Metrics explorer" })).toBeInTheDocument();
  });

  it("names a preset's category and query type in the UI's words", async () => {
    render(
      <MemoryRouter>
        <MetricsExplorerPage />
      </MemoryRouter>,
    );

    // The library's group heading, and the type tag that matches the Range toggle.
    expect(await screen.findByRole("button", { name: /^API server\s*1$/ })).toHaveAttribute("aria-expanded");
    expect(screen.queryByText("range")).toBeNull();
    expect(screen.getAllByText("Range").length).toBeGreaterThan(0);
  });

  // "Advanced" was the chart red on its own tint, 4.2:1 in light.
  it("draws the presets' complexity and type badges at 4.5:1 or more, in every theme", async () => {
    const { container } = render(
      <MemoryRouter>
        <MetricsExplorerPage />
      </MemoryRouter>,
    );
    await screen.findByRole("button", { name: /^API server\s*1$/ });
    for (const group of screen.getAllByRole("button", { expanded: false })) fireEvent.click(group);
    expect(screen.getAllByText("Advanced").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Basic").length).toBeGreaterThan(0);
    expect(lowContrastBadges(container)).toEqual([]);
  });

  it("filters query presets by the deferred search term", async () => {
    const user = userEvent.setup();

    render(
      <MemoryRouter>
        <MetricsExplorerPage />
      </MemoryRouter>,
    );

    await user.type(await screen.findByRole("searchbox", { name: "Search query library" }), "cpu");

    await waitFor(() => {
      expect(
        screen.getAllByText((_, element) => element?.textContent === "Cluster CPU usage").length,
      ).toBeGreaterThan(0);
    });
  });

  it("names presets in the UI's words, or the server's when it sends no id", async () => {
    render(
      <MemoryRouter>
        <MetricsExplorerPage />
      </MemoryRouter>,
    );

    // The library's open first group and the guided start's cards.
    expect((await screen.findAllByText("Cluster CPU usage")).length).toBe(2);
    expect(screen.getAllByText("Overall cluster CPU utilization percentage").length).toBe(2);
    expect(screen.getByText("API request latency p99")).toBeInTheDocument();
    expect(screen.queryByText("Cluster CPU Usage")).toBeNull();
    expect(screen.getAllByText("Etcd Watch Backlog").length).toBeGreaterThan(0);
  });

  it("searches the names and descriptions the user sees", async () => {
    const user = userEvent.setup();

    render(
      <MemoryRouter>
        <MetricsExplorerPage />
      </MemoryRouter>,
    );

    const search = await screen.findByRole("searchbox", { name: "Search query library" });
    await user.type(search, "utilization");
    await waitFor(() => expect(screen.getByRole("button", { name: /^Cluster\s*1$/ })).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /^API server\s*1$/ })).toBeNull();

    // The server's own wording isn't on screen, so it doesn't match.
    await user.clear(search);
    await user.type(search, "saturation");
    expect(await screen.findByText("No matching queries")).toBeInTheDocument();

    // The query type badge's word finds the instant query.
    await user.clear(search);
    await user.type(search, "instant");
    await waitFor(() => expect(screen.getByRole("button", { name: /^etcd\s*1$/ })).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /^Cluster\s*1$/ })).toBeNull();
  });

  it.each([
    [400, "invalid_query", '1:5: parse error: unexpected "("'],
    [504, "query_timeout", "The query took too long for Prometheus. Narrow it to fewer series, or pick a shorter time range."],
    [502, "query_failed", "Prometheus didn't answer the query."],
  ])("shows what the server said about a failed query (%i %s), not that Prometheus isn't configured", async (status, code, message) => {
    const user = userEvent.setup();
    mockMutateAsync.mockRejectedValue(new ApiError(status, "", { error: code, message }));
    render(
      <MemoryRouter initialEntries={["/metrics?query=sumx(rate(x%5B5m%5D))"]}>
        <MetricsExplorerPage />
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole("button", { name: /^Run\s*⌘↵$/ }));
    expect(await screen.findByText("Query failed")).toBeInTheDocument();
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByText("Prometheus not configured")).toBeNull();
  });

  // Only their fill said which was on; a screen reader heard "Range, button" either way.
  it("says which query type and time range are on", async () => {
    mockMutateAsync.mockReset().mockResolvedValue({ resultType: "matrix", series: [], stats: { executionTimeMs: 3, seriesCount: 0, samplesCount: 0 } });
    render(<MemoryRouter initialEntries={["/monitoring?tab=query"]}><MetricsExplorerPage /></MemoryRouter>);
    const type = await screen.findByRole("group", { name: "Query type" });
    expect(within(type).getByRole("button", { name: "Range" })).toHaveAttribute("aria-pressed", "true");
    expect(within(type).getByRole("button", { name: "Instant" })).toHaveAttribute("aria-pressed", "false");
    const range = screen.getByRole("group", { name: "Time range" });
    expect(within(range).getByRole("button", { name: "1h" })).toHaveAttribute("aria-pressed", "true");
    expect(within(range).getByRole("button", { name: "24h" })).toHaveAttribute("aria-pressed", "false");
  });

  // As Prometheus's own page runs the query its address names.
  it("runs the address's query when the page opens, and again when the range changes after a run", async () => {
    mockMutateAsync.mockReset().mockResolvedValue({ resultType: "matrix", series: [], stats: { executionTimeMs: 3, seriesCount: 0, samplesCount: 0 } });
    render(<MemoryRouter initialEntries={["/monitoring?tab=query&query=up"]}><MetricsExplorerPage /></MemoryRouter>);
    await waitFor(() => expect(mockMutateAsync).toHaveBeenCalledTimes(1));
    expect(mockMutateAsync).toHaveBeenLastCalledWith(expect.objectContaining({ query: "up", type: "range" }));

    fireEvent.click(within(screen.getByRole("group", { name: "Time range" })).getByRole("button", { name: "24h" }));
    await waitFor(() => expect(mockMutateAsync).toHaveBeenCalledTimes(2));
    const { start, end } = mockMutateAsync.mock.calls[1]![0] as { start: string; end: string };
    expect(Number(end) - Number(start)).toBe(24 * 60 * 60);

    fireEvent.click(within(screen.getByRole("group", { name: "Query type" })).getByRole("button", { name: "Instant" }));
    await waitFor(() => expect(mockMutateAsync).toHaveBeenCalledTimes(3));
    expect(mockMutateAsync).toHaveBeenLastCalledWith(expect.objectContaining({ query: "up", type: "instant" }));
  });

  // A range picked while a query ran sent another; the first, answering last, replaced the second's result.
  it("shows the answer to the latest run when an earlier one answers after it", async () => {
    const answer = (ms: number) => ({ resultType: "matrix", series: [], stats: { executionTimeMs: ms, seriesCount: 0, samplesCount: 0 } });
    const held: { resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
    mockMutateAsync.mockReset()
      .mockResolvedValueOnce(answer(5))
      .mockImplementation(() => new Promise((resolve, reject) => held.push({ resolve, reject })));
    render(<MemoryRouter initialEntries={["/monitoring?tab=query&query=up"]}><MetricsExplorerPage /></MemoryRouter>);
    expect(await screen.findByText("5ms")).toBeInTheDocument();

    const range = screen.getByRole("group", { name: "Time range" });
    fireEvent.click(within(range).getByRole("button", { name: "7d" }));
    fireEvent.click(within(range).getByRole("button", { name: "15m" }));
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => { held[1]!.resolve(answer(15)); });
    expect(await screen.findByText("15ms")).toBeInTheDocument();
    // The 7d query answers last: it isn't the latest run's.
    await act(async () => { held[0]!.resolve(answer(700)); });
    expect(screen.queryByText("700ms")).toBeNull();
    expect(screen.getByText("15ms")).toBeInTheDocument();

    // Nor is a failure that comes last.
    fireEvent.click(within(range).getByRole("button", { name: "6h" }));
    fireEvent.click(within(range).getByRole("button", { name: "24h" }));
    await waitFor(() => expect(held).toHaveLength(4));
    await act(async () => { held[3]!.resolve(answer(24)); });
    expect(await screen.findByText("24ms")).toBeInTheDocument();
    await act(async () => { held[2]!.reject(new Error("query processing would load too many samples")); });
    expect(screen.queryByText("Query failed")).toBeNull();
    expect(screen.getByText("24ms")).toBeInTheDocument();
  });

  // Picked while the page's first run was on its way, 7d ran nothing, and the hour's answer showed under it.
  it("runs again for a range picked while the first run is on its way", async () => {
    const answer = (ms: number) => ({ resultType: "matrix", series: [], stats: { executionTimeMs: ms, seriesCount: 0, samplesCount: 0 } });
    const held: { resolve: (v: unknown) => void }[] = [];
    mockMutateAsync.mockReset().mockImplementation(() => new Promise((resolve) => held.push({ resolve })));
    render(<MemoryRouter initialEntries={["/monitoring?tab=query&query=up"]}><MetricsExplorerPage /></MemoryRouter>);
    await waitFor(() => expect(held).toHaveLength(1));

    fireEvent.click(within(screen.getByRole("group", { name: "Time range" })).getByRole("button", { name: "7d" }));
    await waitFor(() => expect(held).toHaveLength(2));
    const { start, end } = mockMutateAsync.mock.calls[1]![0] as { start: string; end: string };
    expect(Number(end) - Number(start)).toBe(7 * 24 * 60 * 60);
    await act(async () => { held[1]!.resolve(answer(700)); });
    await act(async () => { held[0]!.resolve(answer(60)); });
    expect(await screen.findByText("700ms")).toBeInTheDocument();
    expect(screen.queryByText("60ms")).toBeNull();
  });

  it("says Prometheus isn't configured only when the server says so", async () => {
    const user = userEvent.setup();
    mockMutateAsync.mockRejectedValue(new ApiError(503, "Service Unavailable", { error: "prometheus_required", message: "The Metrics Explorer requires Prometheus." }));
    render(
      <MemoryRouter initialEntries={["/metrics?query=up"]}>
        <MetricsExplorerPage />
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole("button", { name: /^Run\s*⌘↵$/ }));
    expect(await screen.findByText("Prometheus not configured")).toBeInTheDocument();
    expect(screen.queryByText("Query failed")).toBeNull();
  });
});
