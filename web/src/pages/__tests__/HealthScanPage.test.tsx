// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ScanFinding, ScanResult } from "@/hooks/observability/useHealthScan";
import { ApiError } from "@/lib/api";

const mocks = vi.hoisted(() => ({
  useHealthScan: vi.fn(),
  mutate: vi.fn(),
  // The rule misreads assertions inside vi.hoisted; this one sets the type tests assign to.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  trigger: { data: undefined as unknown, isPending: false },
  setCurrentNamespace: vi.fn(),
  namespace: "all",
}));

vi.mock("@/hooks/observability/useHealthScan", () => ({
  useHealthScan: (ns?: string) => mocks.useHealthScan(ns),
  // Answered at once, as the mocked data says.
  useTriggerHealthScan: () => ({ ...mocks.trigger, reset: () => {}, mutate: (vars: unknown, opts?: { onSuccess?: (data: unknown, vars: unknown) => void }) => { mocks.mutate(vars); opts?.onSuccess?.(mocks.trigger.data, vars); } }),
  useRescan: () => () => Promise.resolve(null),
}));
vi.mock("@/hooks/cluster/useHubContext", () => ({ useIsInsideHub: () => true }));
vi.mock("@/hooks/kube-query/resource-hooks", () => ({
  useNamespaces: () => ({ data: [{ metadata: { name: "shop" } }, { metadata: { name: "payments" } }] }),
}));
vi.mock("@/stores/appStore", () => ({
  useAppStore: (select: (s: Record<string, unknown>) => unknown) => select({
    currentNamespace: mocks.namespace,
    setCurrentNamespace: mocks.setCurrentNamespace,
    timeFormat: "24h",
  }),
}));

import HealthScanPage from "@/pages/observe/HealthScanPage";

function finding(rule: string, severity: ScanFinding["severity"], kind: string, name: string, extra: Partial<ScanFinding> = {}): ScanFinding {
  return {
    rule,
    severity,
    category: kind === "ConfigMap" ? "config" : "pods",
    message: `${kind} "${name}" in "shop" broke ${rule}`,
    resource: { kind, name, namespace: "shop" },
    remediation: `Fix ${rule}.`,
    ...extra,
  };
}

function scan(findings: ScanFinding[], extra: Partial<ScanResult> = {}): ScanResult {
  const summary = { critical: 0, warning: 0, info: 0, total: findings.length, passed: 0 };
  const categorySummaries: ScanResult["categorySummaries"] = {};
  for (const f of findings) {
    summary[f.severity] += 1;
    const c = (categorySummaries[f.category] ??= { critical: 0, warning: 0, info: 0, score: 0, grade: "F" });
    c[f.severity] += 1;
  }
  return {
    summary,
    score: 0,
    grade: "F",
    findings,
    scannedAt: "2026-10-04T07:13:36Z",
    durationMs: 25,
    scope: "cluster",
    resourceCounts: { pods: 4, deployments: 0, endpoints: 3, configmaps: 60 },
    categorySummaries,
    skippedNamespaces: [],
    unavailable: [],
    ...extra,
  };
}

const configMaps = (n: number) => Array.from({ length: n }, (_, i) => finding("CFG-001", "info", "ConfigMap", `cm-${i}`));

const realistic = () => scan([
  finding("SEC-002", "critical", "Pod", "agent-1", { message: 'Container "main" in pod "agent-1" runs in privileged mode' }),
  finding("SEC-001", "warning", "Pod", "web-1", { category: "security" }),
  finding("SEC-001", "warning", "Pod", "web-2", { category: "security" }),
  finding("POD-005", "warning", "Pod", "web-1"),
  ...configMaps(60),
]);

function showScan(data: ScanResult | null, opts: { error?: unknown } = {}) {
  mocks.useHealthScan.mockReturnValue({
    data: data ?? undefined,
    refetch: vi.fn(),
    isFetching: false,
    isError: !!opts.error,
    error: opts.error ?? null,
    dataUpdatedAt: 0,
  });
}

const renderPage = () => render(<MemoryRouter><HealthScanPage /></MemoryRouter>);
const ruleRow = (rule: string) => document.querySelector<HTMLElement>(`[data-rule="${rule}"]`)!;
const toggle = (rule: string) => within(ruleRow(rule)).getAllByRole("button").find((b) => b.hasAttribute("aria-expanded"))!;

beforeEach(() => {
  mocks.namespace = "all";
  mocks.trigger = { data: undefined, isPending: false };
  vi.clearAllMocks();
});

describe("HealthScanPage", () => {
  it("leads with the number of critical findings and warnings, without a grade or score", () => {
    showScan(realistic());
    renderPage();

    expect(screen.getByRole("status")).toHaveTextContent("1 critical finding and 3 warnings");
    expect(screen.getByText(/^Checked 4 pods and 60 ConfigMaps across the cluster at/)).toBeInTheDocument();
    expect(screen.queryByText("0/100")).not.toBeInTheDocument();
    expect(screen.queryByText("F")).not.toBeInTheDocument();
    expect(screen.queryByText(/health score/i)).not.toBeInTheDocument();
  });

  it("says when there is nothing critical or worth a warning", () => {
    showScan(scan(configMaps(2)));
    renderPage();
    expect(screen.getByRole("status")).toHaveTextContent("Nothing critical or worth a warning");
  });

  it("shows category counts by severity", () => {
    showScan(realistic());
    renderPage();
    const pods = screen.getByRole("button", { name: /^Pods/ });
    expect(pods).toHaveTextContent("1 critical");
    expect(pods).toHaveTextContent("1 warning");
    expect(screen.getByRole("button", { name: /^Configuration/ })).toHaveTextContent("60 info");
  });

  it("lists one row per rule, worst first, with a title and the number of objects", () => {
    showScan(realistic());
    renderPage();

    const rows = [...document.querySelectorAll<HTMLElement>("[data-rule]")].map((r) => r.dataset.rule);
    expect(rows).toEqual(["SEC-002", "SEC-001", "POD-005", "CFG-001"]);
    expect(within(ruleRow("SEC-001")).getByText("Container may run as root")).toBeInTheDocument();
    expect(within(ruleRow("SEC-001")).getByText("2 pods")).toBeInTheDocument();
    expect(within(ruleRow("CFG-001")).getByText("60 ConfigMaps")).toBeInTheDocument();
    expect(screen.getByText(/4 rules · 64 findings/)).toBeInTheDocument();
  });

  it("links each object to its page and says the remediation once", () => {
    showScan(realistic());
    renderPage();

    fireEvent.click(toggle("SEC-001"));
    const sec = ruleRow("SEC-001");
    expect(within(sec).getByRole("link", { name: "web-1" })).toHaveAttribute("href", "/resources/pods/shop/web-1");
    expect(within(sec).getByRole("link", { name: "web-2" })).toHaveAttribute("href", "/resources/pods/shop/web-2");
    expect(within(sec).getByText('Pod "web-2" in "shop" broke SEC-001')).toBeInTheDocument();
    expect(within(sec).getAllByText("Set securityContext.runAsNonRoot: true and a non-root runAsUser.")).toHaveLength(1);
  });

  it("shows the one object of a rule in its row", () => {
    showScan(realistic());
    renderPage();
    const row = ruleRow("SEC-002");
    expect(within(row).getByRole("link", { name: "agent-1" })).toHaveAttribute("href", "/resources/pods/shop/agent-1");
    expect(within(row).queryByText(/pods?$/)).not.toBeInTheDocument();
    expect(within(row).getByText('Container "main" in pod "agent-1" runs in privileged mode')).toBeInTheDocument();
  });

  // The one object sits outside the row's button, 12 px after it; the count
  // sat inside, 8 px after the title, so Category moved 4 px between rows.
  it("puts a count 12 px after the title, as far as a single object is", () => {
    showScan(realistic());
    renderPage();
    const count = within(ruleRow("SEC-001")).getByText("2 pods");
    expect(count).toHaveClass("sm:ml-1");
    expect(toggle("SEC-001")).toHaveClass("gap-2");
  });

  it("starts only critical rules open, without rendering the others' objects", () => {
    showScan(realistic());
    renderPage();
    expect(toggle("CFG-001")).toHaveAttribute("aria-expanded", "false");
    expect(within(ruleRow("CFG-001")).queryAllByRole("link")).toHaveLength(0);
    expect(toggle("SEC-001")).toHaveAttribute("aria-expanded", "false");
    expect(within(ruleRow("SEC-001")).queryAllByRole("link")).toHaveLength(0);
  });

  it("shows the first 50 objects of an opened rule, then all of them on request", () => {
    showScan(realistic());
    renderPage();

    fireEvent.click(toggle("CFG-001"));
    const row = ruleRow("CFG-001");
    expect(within(row).getAllByRole("link")).toHaveLength(50);
    fireEvent.click(within(row).getByRole("button", { name: "Show all 60" }));
    expect(within(row).getAllByRole("link")).toHaveLength(60);
    expect(within(row).queryByRole("button", { name: /Show all/ })).not.toBeInTheDocument();

    fireEvent.click(toggle("CFG-001"));
    expect(within(row).queryAllByRole("link")).toHaveLength(0);
  });

  it("filters by severity, category and text", () => {
    showScan(realistic());
    renderPage();
    const rules = () => [...document.querySelectorAll<HTMLElement>("[data-rule]")].map((r) => r.dataset.rule);

    fireEvent.change(screen.getByLabelText("Filter by severity"), { target: { value: "critical" } });
    expect(rules()).toEqual(["SEC-002"]);
    fireEvent.change(screen.getByLabelText("Filter by severity"), { target: { value: "all" } });

    fireEvent.click(screen.getByRole("button", { name: /^Security/, pressed: false }));
    expect(rules()).toEqual(["SEC-001"]);
    fireEvent.click(screen.getByRole("button", { name: /^Security/, pressed: true }));
    expect(rules()).toHaveLength(4);

    // A text filter opens the rules it finds, info ones too.
    fireEvent.change(screen.getByLabelText("Filter findings"), { target: { value: "cm-42" } });
    expect(rules()).toEqual(["CFG-001"]);
    expect(within(ruleRow("CFG-001")).getByRole("link", { name: "cm-42" })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Filter findings"), { target: { value: "no such thing" } });
    expect(screen.getByText("No findings match the current filters.")).toBeInTheDocument();
  });

  it("names the namespace a namespace scan covered and leaves it off the objects", () => {
    mocks.namespace = "shop";
    showScan(scan([finding("SEC-001", "warning", "Pod", "web-1"), finding("SEC-001", "warning", "Pod", "web-2")], { scope: "namespace:shop" }));
    renderPage();
    expect(mocks.useHealthScan).toHaveBeenCalledWith("shop");
    expect(screen.getByText(/^Checked 4 pods and 60 ConfigMaps in shop at/)).toBeInTheDocument();
    expect(within(ruleRow("SEC-001")).queryByText("shop")).not.toBeInTheDocument();
  });

  it("notes the namespaces it skipped", () => {
    showScan(scan([], { skippedNamespaces: ["kube-system"], unavailable: [{ resource: "secrets" }] }));
    renderPage();
    expect(screen.getByText(/Skipped kube-system: you can't list pods there\. Couldn't read secrets\./)).toBeInTheDocument();
    expect(screen.getByText("The scan found nothing to report.")).toBeInTheDocument();
  });

  it("asks for a namespace when the user can't scan the whole cluster", () => {
    showScan(null, { error: new ApiError(403, "Forbidden", { error: "scan_forbidden", message: "You can't list pods across the cluster." }) });
    renderPage();
    expect(screen.getByText("The scan needs a namespace you can read")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "payments" } });
    expect(mocks.setCurrentNamespace).toHaveBeenCalledWith("payments");
  });

  it("says in one sentence that the scan failed, with the server's reason under it", () => {
    showScan(null, { error: new ApiError(500, "Internal Server Error", { error: "scan_failed", message: "the API server timed out" }) });
    renderPage();
    expect(screen.getByRole("heading", { name: "Couldn't run the checks" })).toBeInTheDocument();
    expect(screen.queryByText(/while loading Failed/)).toBeNull();
  });

  it("shows the security-only scan when asked for", () => {
    showScan(realistic());
    mocks.trigger = { data: scan([finding("SEC-001", "warning", "Pod", "web-1", { category: "security" })]), isPending: false };
    renderPage();

    fireEvent.click(screen.getByRole("button", { name: "Security only" }));
    expect(mocks.mutate).toHaveBeenCalledWith({ namespaces: [], categories: ["security"] });
    expect(screen.getByRole("status")).toHaveTextContent("1 warning");
    expect(screen.getByText(/^Security checks only\. Checked/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run full scan" })).toBeInTheDocument();
  });
});
