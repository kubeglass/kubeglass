// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AlertmanagerInfo, FiringAlert, Silence } from "@/hooks/observability/useAlertmanager";

const { state, createSilence, switchTo } = vi.hoisted(() => ({
  state: {
    // The rule misreads assertions inside vi.hoisted; this one sets the type tests assign to.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    status: { available: false, peers: 0 } as AlertmanagerInfo,
    alerts: [] as FiringAlert[],
    silences: [] as Silence[],
  },
  createSilence: vi.fn(),
  switchTo: vi.fn(),
}));

vi.mock("@/hooks/cluster/useSwitchContext", () => ({
  useSwitchContext: () => ({ switchTo, switching: null }),
}));

vi.mock("@/hooks/observability/useAlertmanager", () => {
  const query = <T,>(data: T) => ({ data, isLoading: false, error: null, refetch: vi.fn(), dataUpdatedAt: 0 });
  return {
    useAlertmanagerStatus: () => query(state.status),
    useFiringAlerts: (enabled: boolean) => query(enabled ? state.alerts : undefined),
    useSilences: (enabled: boolean) => query(enabled ? state.silences : undefined),
    useCreateSilence: () => ({ mutate: createSilence, isPending: false, error: null }),
    useExpireSilence: () => ({ mutate: vi.fn(), isPending: false }),
  };
});

vi.mock("@/components/shared/PageScaffold", () => ({
  PageScaffold: ({ actions, children }: { actions?: ReactNode; children: ReactNode }) => (
    <div>
      {actions}
      {children}
    </div>
  ),
}));

vi.mock("@/components/data-list/DataTable", () => ({
  DataTable: <T,>({ data, columns, emptyMessage }: { data: T[]; columns: { key: string; render: (row: T) => ReactNode }[]; emptyMessage: string }) =>
    data.length === 0 ? (
      <p>{emptyMessage}</p>
    ) : (
      <table>
        <tbody>
          {data.map((row, i) => (
            <tr key={i}>
              {columns.map((c) => (
                <td key={c.key}>{c.render(row)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    ),
}));

import AlertManagerPage from "../AlertManagerPage";

function renderPage() {
  return render(
    <MemoryRouter>
      <AlertManagerPage />
    </MemoryRouter>,
  );
}

describe("AlertManagerPage", () => {
  beforeEach(() => {
    state.status = { available: false, peers: 0 };
    state.alerts = [];
    state.silences = [];
    createSilence.mockReset();
    switchTo.mockReset();
  });

  it("explains how to connect when no Alertmanager is found", () => {
    renderPage();
    expect(screen.getByText("No Alertmanager found")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open settings" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /new silence/i })).not.toBeInTheDocument();
  });

  it("offers the cluster whose Alertmanager KubeGlass reads", () => {
    state.status = { available: false, peers: 0, otherCluster: "colima" };
    renderPage();
    expect(screen.getByText("No Alertmanager for this cluster")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Switch to colima" }));
    expect(switchTo).toHaveBeenCalledWith("colima");
  });

  it("shows why a found Alertmanager cannot be reached", () => {
    state.status = { available: true, peers: 0, error: "Alertmanager returned HTTP 403" };
    renderPage();
    expect(screen.getByText("Can't reach Alertmanager")).toBeInTheDocument();
    expect(screen.getByText("Alertmanager returned HTTP 403")).toBeInTheDocument();
  });

  it("lists firing alerts and pre-fills a silence for one", () => {
    state.status = { available: true, peers: 1, source: "discovered", service: "monitoring/alertmanager:http-web", version: "0.28.1" };
    state.alerts = [
      {
        name: "KubePodCrashLooping",
        severity: "critical",
        namespace: "prod",
        message: "Pod is restarting",
        firingSince: new Date(Date.now() - 45 * 60_000).toISOString(),
        labels: {},
      },
    ];
    renderPage();

    expect(screen.getByText(/Found in the cluster: monitoring\/alertmanager:http-web/)).toBeInTheDocument();
    expect(screen.getByText("KubePodCrashLooping")).toBeInTheDocument();
    expect(screen.getByText("45m")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Silence" }));
    expect(screen.getByLabelText("Label value 1")).toHaveValue("KubePodCrashLooping");
    expect(screen.getByLabelText("Label value 2")).toHaveValue("prod");

    // A reason is required before the silence can be created.
    const create = screen.getByRole("button", { name: /create silence/i });
    expect(create).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText(/planned database maintenance/i), { target: { value: "Fixing it" } });
    fireEvent.click(create);
    expect(createSilence).toHaveBeenCalledWith(
      expect.objectContaining({
        comment: "Fixing it",
        createdBy: "",
        matchers: [
          { name: "alertname", value: "KubePodCrashLooping", isEqual: true, isRegex: false },
          { name: "namespace", value: "prod", isEqual: true, isRegex: false },
        ],
      }),
      expect.anything(),
    );
  });

  it("lists every silence on All, and writes a negative regex matcher !~", () => {
    state.status = { available: true, peers: 1 };
    const silence = (id: string, st: Silence["status"]["state"], matcher: Silence["matchers"][number]): Silence => ({
      id, status: { state: st }, matchers: [matcher], startsAt: "2026-10-01T00:00:00Z", endsAt: "2026-10-01T01:00:00Z", createdBy: "jane", comment: id, updatedAt: "2026-10-01T00:00:00Z",
    });
    state.silences = [
      silence("upgrade", "active", { name: "alertname", value: "Kube.*", isEqual: false, isRegex: true }),
      silence("old-maintenance", "expired", { name: "namespace", value: "shop", isEqual: true, isRegex: false }),
    ];
    renderPage();
    expect(screen.getByText('alertname!~"Kube.*"')).toBeInTheDocument();
    expect(screen.queryByText('namespace="shop"')).not.toBeInTheDocument();

    const filter = screen.getByLabelText<HTMLSelectElement>("Filter silences by state");
    fireEvent.change(filter, { target: { value: filter.options[3]!.value } });
    expect(filter.selectedOptions[0]).toHaveTextContent("All");
    expect(screen.getByText('namespace="shop"')).toBeInTheDocument();
    expect(screen.getByText('alertname!~"Kube.*"')).toBeInTheDocument();
  });
});
