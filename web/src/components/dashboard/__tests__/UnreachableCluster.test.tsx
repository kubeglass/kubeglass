// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import type { ContextHealth } from "@/hooks/cluster/useContextsHealth";
import type { HealthStatus } from "@/hooks/cluster/useHealthCheck";
import type * as SwitchContextModule from "@/hooks/cluster/useSwitchContext";
import { useAppStore } from "@/stores/appStore";

const { m } = vi.hoisted(() => ({
  m: {
    health: undefined as Record<string, ContextHealth> | undefined,
    healthError: null as Error | null,
    recheck: vi.fn(),
    problems: [] as { context: string; reachable: boolean; error?: string; counts: { error: number; warn: number } }[],
    contexts: [{ name: "mk", authInfoType: "token" }, { name: "t" }, { name: "colima" }] as { name: string; authInfoType?: string }[],
    reach: undefined as HealthStatus | undefined,
  },
}));
vi.mock("@/hooks/cluster/useHealthCheck", () => ({ useHealthCheck: () => ({ data: m.reach }) }));
vi.mock("@/hooks/cluster/useContextsHealth", () => ({ useContextsHealth: () => ({ data: m.health, error: m.healthError, refetch: m.recheck, isFetching: false }) }));
vi.mock("@/hooks/cluster/useProblems", () => ({ useClustersProblems: () => ({ data: m.problems }) }));
vi.mock("@/hooks/kube-query/resource-hooks", async (orig) => ({ ...(await orig<object>()), useContexts: () => ({ data: m.contexts.map((c) => ({ ...c, isCurrent: c.name === "mk" })) }) }));
const mockSwitch = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/hooks/cluster/useSwitchContext", async (importOriginal) => {
  const actual = await importOriginal<typeof SwitchContextModule>();
  return { ...actual, useSwitchContext: () => ({ switchTo: mockSwitch, switching: null }) };
});

import { UnreachableCluster } from "../UnreachableCluster";

const renderScreen = (onRetry = vi.fn()) => render(<MemoryRouter><UnreachableCluster onRetry={onRetry} retrying={false} /></MemoryRouter>);

describe("UnreachableCluster", () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: "mk" });
    m.health = undefined;
    m.healthError = null;
    m.reach = { healthy: false, reason: "cluster" };
    m.problems = [{ context: "mk", reachable: false, error: "the cluster didn't answer", counts: { error: 0, warn: 0 } }];
  });

  it("says it is the cluster and not KubeGlass, and offers the clusters that answer", async () => {
    m.health = {
      mk: { context: "mk", reachable: false, latencyMs: 5000 },
      t: { context: "t", reachable: false, latencyMs: 3 },
      colima: { context: "colima", reachable: true, latencyMs: 13 },
    };
    const onRetry = vi.fn();
    const user = userEvent.setup();
    renderScreen(onRetry);
    expect(screen.getByRole("heading", { name: "mk didn't answer" })).toBeInTheDocument();
    expect(screen.getByText(/KubeGlass itself is fine/)).toBeInTheDocument();
    // Only the cluster that answers is offered, with Try again; no sample data while a real cluster works.
    expect(screen.queryByRole("button", { name: "Switch to t" })).toBeNull();
    expect(screen.queryByRole("button", { name: /sample data/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Switch to colima" }));
    expect(mockSwitch).toHaveBeenCalledWith("colima");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalled();
  });

  // It said "mk didn't answer" and "check the network" for each of these.
  it("says why the connection check couldn't use the cluster", () => {
    m.reach = { healthy: false, reason: "cluster", why: { reason: "pluginMissing", program: "gke-gcloud-auth-plugin" } };
    const { unmount } = renderScreen();
    expect(screen.getByRole("heading", { name: "KubeGlass can't get credentials for mk" })).toBeInTheDocument();
    expect(screen.getByText(/Its credential plugin, gke-gcloud-auth-plugin, isn't installed/)).toBeInTheDocument();
    expect(screen.queryByText(/network/)).toBeNull();
    unmount();

    m.reach = { healthy: false, reason: "cluster", why: { reason: "certificateHost", host: "wrong-name.example", names: ["colima"] } };
    const second = renderScreen();
    expect(screen.getByRole("heading", { name: "KubeGlass doesn't trust mk's certificate" })).toBeInTheDocument();
    expect(screen.getByText("Its API server's certificate is for colima, not wrong-name.example.")).toBeInTheDocument();
    second.unmount();

    m.reach = { healthy: false, reason: "cluster", why: { reason: "slow" } };
    renderScreen();
    expect(screen.getByRole("heading", { name: "mk is slow to answer" })).toBeInTheDocument();
    expect(screen.getByText(/doesn't count it as unreachable/)).toBeInTheDocument();
  });

  it("offers sample data when no cluster answers", () => {
    m.health = { t: { context: "t", reachable: false, latencyMs: 3 }, colima: { context: "colima", reachable: false, latencyMs: 3 } };
    renderScreen();
    expect(screen.getByRole("button", { name: "Explore with sample data" })).toBeInTheDocument();
  });

  it("says a cluster that waits for a sign-in needs one", () => {
    m.problems = [{ context: "mk", reachable: false, error: "not signed in yet", counts: { error: 0, warn: 0 } }];
    renderScreen();
    expect(screen.getByRole("heading", { name: "mk needs a sign-in" })).toBeInTheDocument();
  });

  it("says it couldn't check the others when their check fails, instead of checking forever", async () => {
    m.healthError = new TypeError("Failed to fetch");
    renderScreen();
    expect(screen.queryByText("Checking your other clusters…")).toBeNull();
    expect(screen.getByText("Couldn't check your other clusters.")).toBeInTheDocument();
    // Whether one works isn't known, so no sample data yet.
    expect(screen.queryByRole("button", { name: /sample data/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(m.recheck).toHaveBeenCalled();
  });

  it("has no accessibility violations while it checks the others", async () => {
    const { container } = renderScreen();
    expect(screen.getByText("Checking your other clusters…")).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });
});
