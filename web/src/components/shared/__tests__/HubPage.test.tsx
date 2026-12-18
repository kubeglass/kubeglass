// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { NavContext } from "@/lib/navigation";

const nav: { ctx: NavContext } = vi.hoisted(() => ({ ctx: {} }));
vi.mock("@/hooks/ui/useNavContext", () => ({ useNavContext: () => nav.ctx }));

import { HubPage } from "../HubPage";

const panels = { restarts: () => <p>restarts panel</p>, alerts: () => <p>alerts panel</p>, rightsizing: () => <p>rightsizing panel</p>, query: () => <p>query panel</p> };
function Address() {
  return <output data-testid="address">{useLocation().search}</output>;
}
const renderAt = (url: string) => render(<MemoryRouter initialEntries={[url]}><HubPage hubId="monitoring" panels={panels} /><Address /></MemoryRouter>);

describe("HubPage", () => {
  // /monitoring?tab=query without Prometheus access landed on Restarts without a word.
  it("says why a linked tab isn't there and which one opened instead", async () => {
    nav.ctx = { metrics: { prometheus: undefined } };
    renderAt("/monitoring?tab=query");
    expect(await screen.findByText("restarts panel")).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("PromQL isn't available here, so Restarts opened instead. It needs a Prometheus for this cluster that you may query, and KubeGlass has none.");
  });

  // After Vulnerabilities' severity=CRITICAL, Policies asked for CRITICAL violations and said there were none.
  it("opens another tab without the last tab's filters, in the same cluster and namespace", async () => {
    nav.ctx = {};
    renderAt("/monitoring?tab=alerts&severity=critical&q=web&ctx=prod&ns=shop");
    expect(await screen.findByText("alerts panel")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /Restarts/ }));
    expect(await screen.findByText("restarts panel")).toBeInTheDocument();
    expect(screen.getByTestId("address")).toHaveTextContent(/^\?ctx=prod&ns=shop$/);

    fireEvent.click(screen.getByRole("tab", { name: /Alerts/ }));
    expect(await screen.findByText("alerts panel")).toBeInTheDocument();
    expect(screen.getByTestId("address")).toHaveTextContent(/^\?ctx=prod&ns=shop&tab=alerts$/);
  });

  it("says nothing while it doesn't know yet, or when the tab is there", async () => {
    nav.ctx = {};
    const { unmount } = renderAt("/monitoring?tab=query");
    expect(await screen.findByText("restarts panel")).toBeInTheDocument();
    expect(screen.queryByRole("note")).toBeNull();
    unmount();
    nav.ctx = { metrics: { prometheus: { location: "in-cluster", nodeMetrics: true, containerMetrics: true } } };
    renderAt("/monitoring?tab=query");
    expect(await screen.findByText("query panel")).toBeInTheDocument();
    expect(screen.queryByRole("note")).toBeNull();
  });
});
