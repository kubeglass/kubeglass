// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// The Checks page with its real scan hooks: what it asks the server, and what
// it shows when a scan fails. HealthScanPage.test.tsx covers the layout with
// the hooks mocked.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ScanResult } from "@/hooks/observability/useHealthScan";
import { ApiError } from "@/lib/api";

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get, post } }));
vi.mock("@/hooks/cluster/useHubContext", () => ({ useIsInsideHub: () => true }));
vi.mock("@/hooks/kube-query/resource-hooks", () => ({ useNamespaces: () => ({ data: undefined }) }));
const store = vi.hoisted(() => ({ namespace: "all" }));
vi.mock("@/stores/appStore", () => ({
  useAppStore: (select: (s: Record<string, unknown>) => unknown) => select({
    currentNamespace: store.namespace,
    setCurrentNamespace: () => {},
    timeFormat: "24h",
  }),
}));

import HealthScanPage from "@/pages/observe/HealthScanPage";

function scan(warnings: number, scannedAt: string): ScanResult {
  return {
    summary: { critical: 0, warning: warnings, info: 0, total: warnings, passed: 0 },
    score: 0,
    grade: "F",
    findings: Array.from({ length: warnings }, (_, i) => ({
      rule: "POD-005",
      severity: "warning" as const,
      category: "pods",
      message: `pod web-${i} has no readiness probe`,
      resource: { kind: "Pod", name: `web-${i}`, namespace: "shop" },
      remediation: "Add a readiness probe.",
    })),
    scannedAt,
    durationMs: 20,
    scope: "cluster",
    resourceCounts: { pods: 3 },
    categorySummaries: {},
  };
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const ui = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter><HealthScanPage /></MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(ui());
  return { ...view, rerenderPage: () => view.rerender(ui()) };
}

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  store.namespace = "all";
});

describe("HealthScanPage scans", () => {
  // The server keeps a scan for a minute. Opening the page may use it; a
  // press on Scan again must not, or a fix made a moment ago still shows.
  it("asks the server for a new scan on Scan again", async () => {
    get.mockResolvedValueOnce({ data: scan(2, "2026-10-16T07:13:00Z") });
    renderPage();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("2 warnings"));
    expect(get.mock.calls[0]![1].params).toEqual({});

    get.mockResolvedValueOnce({ data: scan(1, "2026-10-16T07:13:20Z") });
    fireEvent.click(screen.getByRole("button", { name: "Scan again" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("1 warning"));
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1]![1].params).toEqual({ refresh: "true" });
  });

  // The old scan and its time stayed up, and the spinner stopped, as if the scan had run.
  it("says in the page that Scan again failed, keeping the scan it has", async () => {
    get.mockResolvedValueOnce({ data: scan(2, "2026-10-16T07:13:00Z") });
    renderPage();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("2 warnings"));

    get.mockRejectedValueOnce(new ApiError(504, "Gateway Timeout", { error: "timeout", message: "The request took too long" }));
    fireEvent.click(screen.getByRole("button", { name: "Scan again" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't run the checks");
    expect(screen.getByRole("status")).toHaveTextContent("2 warnings");

    get.mockResolvedValueOnce({ data: scan(1, "2026-10-16T07:14:00Z") });
    fireEvent.click(within(alert).getByRole("button", { name: /Try again/ }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("1 warning"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(get.mock.calls[2]![1].params).toEqual({ refresh: "true" });
  });

  it("asks for a new scan on Security only", async () => {
    get.mockResolvedValueOnce({ data: scan(2, "2026-10-16T07:13:00Z") });
    post.mockResolvedValueOnce({ data: scan(1, "2026-10-16T07:13:20Z") });
    renderPage();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("2 warnings"));

    fireEvent.click(screen.getByRole("button", { name: "Security only" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("1 warning"));
    expect(post).toHaveBeenCalledWith("/api/v1/health-scan", { namespaces: [], categories: ["security"] }, { params: { refresh: "true" } });
  });

  // The page was its two buttons and nothing else: the full scan hidden,
  // the failure only in a toast.
  it("keeps the full scan and says in the page that a security-only scan failed", async () => {
    get.mockResolvedValueOnce({ data: scan(2, "2026-10-16T07:13:00Z") });
    post.mockRejectedValueOnce(new ApiError(500, "Internal Server Error", { error: "scan_failed", message: "Health scan failed" }));
    renderPage();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("2 warnings"));

    fireEvent.click(screen.getByRole("button", { name: "Security only" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't run the security checks");
    expect(screen.getByRole("status")).toHaveTextContent("2 warnings");
    expect(screen.queryByText(/^Security checks only\./)).not.toBeInTheDocument();

    post.mockResolvedValueOnce({ data: scan(1, "2026-10-16T07:14:00Z") });
    fireEvent.click(within(alert).getByRole("button", { name: /Try again|Retry/ }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("1 warning"));
    expect(screen.getByText(/^Security checks only\./)).toBeInTheDocument();
  });

  // The security-only answer for the namespace picked before showed under the one picked since.
  it("doesn't show a security-only scan under a namespace picked while it ran", async () => {
    get.mockResolvedValueOnce({ data: scan(2, "2026-10-16T07:13:00Z") });
    let answer: (v: unknown) => void = () => {};
    post.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const { rerenderPage } = renderPage();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("2 warnings"));
    fireEvent.click(screen.getByRole("button", { name: "Security only" }));

    store.namespace = "shop";
    get.mockResolvedValueOnce({ data: scan(3, "2026-10-16T07:14:00Z") });
    rerenderPage();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("3 warnings"));
    // Nor does it hold this namespace's buttons while it runs.
    expect(screen.getByRole("button", { name: "Scan again" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Security only" })).toBeEnabled();
    answer({ data: scan(1, "2026-10-16T07:14:10Z") });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByRole("status")).toHaveTextContent("3 warnings");
    expect(screen.queryByText(/^Security checks only\./)).not.toBeInTheDocument();
  });

  // The namespaces can't be listed either, so the list to pick from is
  // empty; the top bar's picker takes a name typed in.
  it("offers the namespace picker when the scan is refused and the namespaces can't be listed", async () => {
    get.mockRejectedValueOnce(new ApiError(403, "Forbidden", { error: "scan_forbidden", message: "You can't list pods in any namespace this scan covers." }));
    const opened = vi.fn();
    window.addEventListener("kubeglass:open-namespace-picker", opened);
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Choose a namespace" }));
    expect(opened).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    window.removeEventListener("kubeglass:open-namespace-picker", opened);
  });
});
