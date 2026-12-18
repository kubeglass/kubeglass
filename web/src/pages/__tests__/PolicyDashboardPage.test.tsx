// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PolicyFilters, PolicyViolation, PolicyViolationsResponse } from "@/hooks/security/usePolicyViolations";
import { useAppStore } from "@/stores/appStore";

const violations: PolicyViolation[] = [
  { engine: "gatekeeper", policy: "must-have-owner", severity: "", action: "deny", message: "missing label owner", resourceKind: "Namespace", resourceName: "shop" },
  { engine: "kyverno", policy: "require-probes", rule: "validate-probes", severity: "medium", action: "audit", message: "no probes", resourceKind: "Deployment", resourceName: "web", resourceNamespace: "shop" },
  { engine: "kyverno", policy: "unreadable", rule: "r", severity: "low", action: "", message: "x", resourceKind: "Pod", resourceName: "p", resourceNamespace: "shop" },
];

const answer = vi.hoisted(() => {
  const summary: { total: number; bySeverity: Record<string, number>; byEngine: Record<string, number>; byAction: Record<string, number>; policyCount: number } =
    { total: 3, bySeverity: { none: 1, medium: 1, low: 1 }, byEngine: {}, byAction: {}, policyCount: 3 };
  // What the answer says it read: engines and what was left out.
  const read: Partial<PolicyViolationsResponse> = {};
  return { summary, violations: undefined as PolicyViolation[] | undefined, read, filters: [] as PolicyFilters[] };
});

vi.mock("@/hooks/security/usePolicyViolations", () => ({
  usePolicyViolations: (filters: PolicyFilters) => {
    answer.filters.push(filters);
    return {
      data: { violations: answer.violations ?? violations, summary: answer.summary, ...answer.read },
      isLoading: false, isError: false, refetch: vi.fn(),
    };
  },
}));

vi.mock("@/hooks/cluster/useHubContext", () => ({ useIsInsideHub: () => true }));

vi.mock("@/components/data-list/DataTable", () => ({
  DataTable: <T,>({ data, columns }: { data: T[]; columns: { key: string; render: (row: T) => ReactNode }[] }) => (
    <table>
      <tbody>
        {data.map((row, i) => (
          <tr key={i}>
            {columns.map((c) => <td key={c.key}>{c.render(row)}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

import PolicyDashboardPage from "../govern/PolicyDashboardPage";

/** The summary cards, label to count. */
function tiles(): Record<string, number> {
  return Object.fromEntries([...document.querySelectorAll(".kg-card")].map((card) => [
    card.querySelector(".kg-page-title + p")?.textContent ?? "", Number(card.querySelector(".kg-page-title")?.textContent),
  ]));
}

describe("PolicyDashboardPage", () => {
  it("shows no severity instead of inventing one, and the policy's action", () => {
    render(<MemoryRouter><PolicyDashboardPage /></MemoryRouter>);
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    expect(within(rows[0]!).getByText("No severity")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("deny")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("audit")).toBeInTheDocument();
    expect(within(rows[2]!).getByTitle(/couldn't read this policy/)).toBeInTheDocument();
    // A screen reader hears the reason, not "dash".
    expect(within(rows[2]!).getByText(/couldn't read this policy/)).toHaveClass("sr-only");
    // The cards count the violations without a severity.
    expect(screen.getAllByText("No severity").length).toBeGreaterThan(1);
  });

  // Kyverno reports info, which the severity filter offers: it has a card
  // when there are such violations, so the cards add up to the total.
  it("has a card per severity that add up to the violations", () => {
    answer.summary = { total: 13, bySeverity: { high: 3, medium: 6, low: 2, info: 1, none: 1 }, byEngine: {}, byAction: {}, policyCount: 11 };
    render(<MemoryRouter><PolicyDashboardPage /></MemoryRouter>);
    const cards = tiles();
    expect(cards).toEqual({ Violations: 13, High: 3, Medium: 6, Low: 2, Info: 1, "No severity": 1, Policies: 11 });
    expect(cards.High! + cards.Medium! + cards.Low! + cards.Info! + cards["No severity"]!).toBe(cards.Violations);
  });

  // The server answers the engine and severity filters, and its counts are
  // of that answer: nothing under a filter is nothing that matches, not an
  // all-clear, and the cards say what they count.
  it("says nothing matches the filters, with a way to clear them", () => {
    answer.violations = [];
    answer.summary = { total: 0, bySeverity: {}, byEngine: {}, byAction: {}, policyCount: 0 };
    function Address() { return <p data-testid="address">{useLocation().search}</p>; }
    render(<MemoryRouter initialEntries={["/security?tab=policies&engine=kyverno&severity=high"]}><PolicyDashboardPage /><Address /></MemoryRouter>);
    expect(screen.getByText("No violations match the current filters")).toBeInTheDocument();
    expect(screen.queryByText(/every resource passes/)).not.toBeInTheDocument();
    expect(screen.getByText("The counts are of the violations the filters pick.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByTestId("address")).toHaveTextContent(/^\?tab=policies$/);
    expect(screen.queryByText("The counts are of the violations the filters pick.")).not.toBeInTheDocument();
    // The button goes with the empty state; focus goes to the filters, not the page.
    expect(screen.getByRole("combobox", { name: "Filter by engine" })).toHaveFocus();
    answer.violations = undefined;
  });

  // No violations is an all-clear only from an engine whose reports were
  // read, and only when nothing was left out.
  describe("says what it couldn't read", () => {
    const none = { total: 0, bySeverity: {}, byEngine: {}, byAction: {}, policyCount: 0 };
    function show(read: Partial<PolicyViolationsResponse>, opts: { violations?: PolicyViolation[]; at?: string } = {}) {
      answer.violations = opts.violations ?? [];
      answer.summary = opts.violations ? { total: opts.violations.length, bySeverity: {}, byEngine: {}, byAction: {}, policyCount: 1 } : none;
      answer.read = read;
      render(<MemoryRouter initialEntries={[opts.at ?? "/security?tab=policies"]}><PolicyDashboardPage /></MemoryRouter>);
    }
    afterEach(() => {
      answer.violations = undefined;
      answer.read = {};
    });

    it("gives no all-clear when the reports were refused", () => {
      show({ engines: { gatekeeper: "notInstalled", kyverno: "forbidden" } });
      expect(screen.queryByText("No policy violations")).not.toBeInTheDocument();
      expect(screen.getByText("KubeGlass couldn't read the policy reports")).toBeInTheDocument();
      expect(screen.getByText("You may not list Kyverno's policy reports, so its violations aren't included.")).toBeInTheDocument();
      expect(screen.getByText("OPA Gatekeeper isn't installed.")).toBeInTheDocument();
      // Nothing was counted, so there are no counts, as on Vulnerabilities.
      expect(tiles()).toEqual({});
    });

    it("says when no engine is installed", () => {
      show({ engines: { gatekeeper: "notInstalled", kyverno: "notInstalled" } });
      expect(screen.queryByText("No policy violations")).not.toBeInTheDocument();
      expect(screen.getByText("No policy engine is installed")).toBeInTheDocument();
    });

    // Under an engine filter the server reports only that engine: one that
    // isn't installed says nothing about the other.
    it.each([
      ["gatekeeper", "OPA Gatekeeper"],
      ["kyverno", "Kyverno"],
    ])("says the engine picked, %s, isn't installed, with a way to clear the filters", (engine, name) => {
      function Address() { return <p data-testid="address">{useLocation().search}</p>; }
      answer.violations = [];
      answer.summary = none;
      answer.read = { engines: { [engine]: "notInstalled" } };
      render(<MemoryRouter initialEntries={[`/security?tab=policies&engine=${engine}&severity=high`]}><PolicyDashboardPage /><Address /></MemoryRouter>);
      expect(screen.queryByText("No policy engine is installed")).not.toBeInTheDocument();
      expect(screen.queryByText(/Neither OPA Gatekeeper nor Kyverno/)).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { name: `${name} isn't installed` })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
      expect(screen.getByTestId("address")).toHaveTextContent(/^\?tab=policies$/);
    });

    it("offers to try again when the API server failed", () => {
      show({ engines: { gatekeeper: "unavailable", kyverno: "notInstalled" } });
      expect(screen.getByText("KubeGlass couldn't read OPA Gatekeeper's constraints: the API server didn't answer.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    });

    it("says nothing was found only in what it read, when namespaces were skipped", () => {
      show({ engines: { gatekeeper: "notInstalled", kyverno: "ok" }, skippedNamespaces: ["kube-system"], skippedClusterReports: true });
      expect(screen.queryByText("No policy violations")).not.toBeInTheDocument();
      expect(screen.getByText("No violations in the reports KubeGlass could read")).toBeInTheDocument();
      expect(screen.getByText("You can't list Kyverno's policy reports in kube-system, so its violations there aren't included.")).toBeInTheDocument();
      expect(screen.getByText(/You may not list Kyverno's ClusterPolicyReports/)).toBeInTheDocument();
    });

    it("gives the all-clear, naming the engine that was read", () => {
      show({ engines: { gatekeeper: "notInstalled", kyverno: "ok" } });
      expect(screen.getByText("No policy violations")).toBeInTheDocument();
      expect(screen.getByText("Kyverno reports no violation. OPA Gatekeeper isn't installed.")).toBeInTheDocument();
    });

    it("lists the violations it read and says what it left out", () => {
      show({ engines: { gatekeeper: "ok", kyverno: "ok" }, skippedConstraints: ["k8sallowedrepos"] }, { violations: violations.slice(0, 1) });
      expect(screen.getByRole("table")).toBeInTheDocument();
      expect(screen.getByText("You may not list the constraints of the Gatekeeper template k8sallowedrepos, so their violations aren't included.")).toBeInTheDocument();
    });

    // An engine read in part lists what it read; the page says what it
    // left out, whatever the other engine's state, and counts what it read.
    it("lists what an engine read in part, and says what it couldn't read", () => {
      show({ engines: { gatekeeper: "ok", kyverno: "forbidden" }, unavailableConstraints: ["k8sallowedrepos"] }, { violations: violations.slice(0, 1) });
      expect(screen.getByRole("table")).toBeInTheDocument();
      expect(screen.getByText("KubeGlass couldn't read the constraints of the Gatekeeper template k8sallowedrepos: the API server didn't answer.")).toBeInTheDocument();
      expect(screen.getByText("You may not list Kyverno's policy reports, so its violations aren't included.")).toBeInTheDocument();
      expect(tiles().Violations).toBe(1);
      expect(screen.getByText("The counts are of the reports KubeGlass could read.")).toBeInTheDocument();
    });

    it("lists the violations an engine gave even when it says it failed, with the notice and the cards", () => {
      show({ engines: { gatekeeper: "unavailable", kyverno: "forbidden" } }, { violations: violations.slice(0, 1) });
      expect(screen.getByRole("table")).toBeInTheDocument();
      expect(screen.getByText("KubeGlass couldn't read OPA Gatekeeper's constraints: the API server didn't answer.")).toBeInTheDocument();
      expect(screen.getByText("You may not list Kyverno's policy reports, so its violations aren't included.")).toBeInTheDocument();
      expect(tiles().Violations).toBe(1);
      expect(screen.getByText("The counts are of the reports KubeGlass could read.")).toBeInTheDocument();
    });

    it("says when Kyverno's ClusterPolicyReports failed", () => {
      show({ engines: { kyverno: "ok" }, clusterReportsUnavailable: true }, { violations: violations.slice(1, 2) });
      expect(screen.getByText(/KubeGlass couldn't read Kyverno's ClusterPolicyReports: the API server didn't answer/)).toBeInTheDocument();
    });

    it("says nothing about what it read when it read everything", () => {
      show({ engines: { gatekeeper: "ok", kyverno: "ok" } }, { violations: violations.slice(0, 1) });
      expect(screen.queryByText("The counts are of the reports KubeGlass could read.")).not.toBeInTheDocument();
    });

    it("says it couldn't read the reports under a filter too, not that nothing matches", () => {
      show({ engines: { kyverno: "forbidden" } }, { at: "/security?tab=policies&engine=kyverno" });
      expect(screen.queryByText("No violations match the current filters")).not.toBeInTheDocument();
      expect(screen.getByText("KubeGlass couldn't read the policy reports")).toBeInTheDocument();
    });
  });

  // A user who may read only some namespaces has them in Settings: under
  // All namespaces the page asks for those, as Certificates does.
  it("reads the picked namespace, or the allowed ones", () => {
    useAppStore.setState({ currentNamespace: "shop", currentContext: "c", allowedNamespacesByContext: { c: ["shop", "billing"] } });
    const { unmount } = render(<MemoryRouter><PolicyDashboardPage /></MemoryRouter>);
    expect(answer.filters.at(-1)).toEqual({ namespace: "shop" });
    unmount();

    useAppStore.setState({ currentNamespace: "all" });
    render(<MemoryRouter><PolicyDashboardPage /></MemoryRouter>);
    expect(answer.filters.at(-1)).toEqual({ namespaces: ["shop", "billing"] });
    useAppStore.setState({ allowedNamespacesByContext: {} });
  });

  // With the allowed namespaces asked for, the server counts only the
  // violations it lists, as in a namespace.
  it("says the cards count the listed ones when it asks for the allowed namespaces", () => {
    answer.read = { engines: { gatekeeper: "ok" }, truncated: [{ engine: "gatekeeper", policy: "must-have-owner", listed: 20, total: 312 }] };
    useAppStore.setState({ currentNamespace: "all", currentContext: "c", allowedNamespacesByContext: { c: ["shop"] } });
    render(<MemoryRouter><PolicyDashboardPage /></MemoryRouter>);
    expect(screen.getByText(/In the allowed namespaces the cards count the listed ones only/)).toBeInTheDocument();
    useAppStore.setState({ allowedNamespacesByContext: {} });
    answer.read = {};
  });

  // Gatekeeper's audit keeps 20 violations a constraint by default: the
  // cards count them all, and the page says which aren't listed.
  it("says when Gatekeeper lists only some of a constraint's violations", () => {
    answer.read = { engines: { gatekeeper: "ok", kyverno: "ok" }, truncated: [{ engine: "gatekeeper", policy: "must-have-owner", listed: 20, total: 312 }] };
    render(<MemoryRouter><PolicyDashboardPage /></MemoryRouter>);
    expect(screen.getByText(/Gatekeeper lists 20 of the 312 violations of must-have-owner/)).toBeInTheDocument();
    expect(screen.getByText(/The cards count all of them/)).toBeInTheDocument();
    answer.read = {};
  });

  it("names every constraint it cuts, and in a namespace says the cards count the listed ones", () => {
    answer.read = { engines: { gatekeeper: "ok" }, truncated: [
      { engine: "gatekeeper", policy: "must-have-owner", listed: 20, total: 312 },
      { engine: "gatekeeper", policy: "allowed-repos", listed: 20, total: 57 },
    ] };
    useAppStore.setState({ currentNamespace: "shop" });
    render(<MemoryRouter><PolicyDashboardPage /></MemoryRouter>);
    expect(screen.getByText(/Gatekeeper lists only some of the violations of 2 constraints.*must-have-owner \(20 of 312\), allowed-repos \(20 of 57\)/)).toBeInTheDocument();
    expect(screen.getByText(/In a namespace the cards count the listed ones only/)).toBeInTheDocument();
    useAppStore.setState({ currentNamespace: "all" });
    answer.read = {};
  });

  // A refresh that changes a row isn't read out; the notices above the
  // table are, once each.
  it("reads out its notices, not the table", () => {
    answer.read = { engines: { gatekeeper: "ok", kyverno: "ok" }, skippedConstraints: ["k8sallowedrepos"], truncated: [{ engine: "gatekeeper", policy: "must-have-owner", listed: 20, total: 312 }] };
    render(<MemoryRouter><PolicyDashboardPage /></MemoryRouter>);
    expect(screen.getByRole("table").closest("[aria-live], [role=status]")).toBeNull();
    expect(screen.getAllByRole("status").length).toBeGreaterThanOrEqual(2);
    expectNoNestedLiveRegions();
    answer.read = {};
  });

  it("reads out an empty state once", () => {
    answer.violations = [];
    answer.read = { engines: { gatekeeper: "notInstalled", kyverno: "ok" } };
    render(<MemoryRouter><PolicyDashboardPage /></MemoryRouter>);
    expect(screen.getByRole("status")).toHaveTextContent("No policy violations");
    expectNoNestedLiveRegions();
    answer.violations = undefined;
    answer.read = {};
  });
});

/** Each live region on the page sits in none: a region inside another can be read twice. */
function expectNoNestedLiveRegions() {
  for (const region of document.querySelectorAll("[aria-live], [role=status], [role=alert]")) {
    expect(region.parentElement?.closest("[aria-live], [role=status], [role=alert]") ?? null).toBeNull();
  }
}

