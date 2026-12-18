// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { ChangeEntry } from "@/hooks/observability/useChanges";

vi.mock("@/hooks/kube-query/resource-hooks", async (orig) => ({
  ...(await orig<object>()),
  useContexts: () => ({ data: [{ name: "colima", isCurrent: true }, { name: "mk", isCurrent: false, authInfoType: "token" }, { name: "shopkube-staging-us-east-1", isCurrent: false }, { name: "test-limited", isCurrent: false }, { name: "test-other", isCurrent: false }, { name: "test-viewer", isCurrent: false }, { name: "arn:aws:eks:us-east-1:123456789012:cluster/prod-payments", isCurrent: false }] }),
}));
vi.mock("@/hooks/cluster/useProblems", () => ({
  useClustersProblems: () => ({ data: [
    { context: "colima", reachable: true, counts: { error: 0, warn: 0 } },
    { context: "mk", reachable: false, error: "the cluster didn't answer", counts: { error: 0, warn: 0 } },
    { context: "shopkube-staging-us-east-1", reachable: true, counts: { error: 0, warn: 1 } },
    { context: "test-other", reachable: false, error: "the token you signed in with is for another cluster", counts: { error: 0, warn: 0 } },
    { context: "test-viewer", reachable: false, error: "the cluster refused this user", counts: { error: 0, warn: 0 } },
    { context: "arn:aws:eks:us-east-1:123456789012:cluster/prod-payments", reachable: false, error: "the cluster didn't answer", counts: { error: 0, warn: 0 } },
    { context: "test-limited", reachable: true, counts: { error: 0, warn: 0 }, unavailable: ["pods", "deployments", "statefulsets", "daemonsets", "jobs", "cronjobs", "nodes", "namespaces", "services", "ingresses", "persistentvolumeclaims", "poddisruptionbudgets", "horizontalpodautoscalers"] },
  ] }),
}));

import { imageMove, isDeploy, OtherClusters, podsText } from "@/components/dashboard/OverviewPanels";

const change = (c: Partial<ChangeEntry>): ChangeEntry => ({ id: 1, time: "", action: "updated", resource: "deployments", kind: "Deployment", name: "api", ...c });

describe("podsText", () => {
  it("accounts for every pod, so a finished job pod doesn't read as down", () => {
    expect(podsText({ total: 43, running: 42, pending: 0, failed: 0, succeeded: 1 })).toBe("42 running, 1 completed");
    expect(podsText({ total: 10, running: 7, pending: 1, failed: 1 })).toBe("7 running, 1 pending, 1 completed, 1 failed");
    expect(podsText({ total: 3, running: 3, pending: 0, failed: 0, succeeded: 0 })).toBe("3 running");
  });
});

describe("deploys", () => {
  it("are workloads created or given a new image", () => {
    expect(isDeploy(change({ fields: [{ path: "spec.template.spec.containers[api].image", old: "a:1", new: "a:2" }] }))).toBe(true);
    expect(isDeploy(change({ action: "created" }))).toBe(true);
    expect(isDeploy(change({ fields: [{ path: "spec.replicas", old: "2", new: "3" }] }))).toBe(false);
    expect(isDeploy(change({ kind: "ConfigMap", action: "created" }))).toBe(false);
    expect(isDeploy(change({ action: "deleted" }))).toBe(false);
  });

  it("show the tag that moved, or the images when the repository changed", () => {
    expect(imageMove("ghcr.io/shop/api:2.4.0", "ghcr.io/shop/api:2.4.1")).toBe("2.4.0 → 2.4.1");
    expect(imageMove("localhost:5000/api:1", "localhost:5000/api:2")).toBe("1 → 2");
    expect(imageMove("docker.io/grafana/grafana:12", "ghcr.io/grafana/grafana:13")).toBe("grafana:12 → grafana:13");
  });
});

describe("OtherClusters", () => {
  it("says what the cluster switcher says, and lets the state give way before the name", () => {
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><OtherClusters current="colima" /></MemoryRouter></QueryClientProvider>);
    const mk = screen.getByRole("button", { name: "Switch to mk: Doesn't answer. The API server didn't answer." });
    expect(mk).toHaveClass("max-w-88");
    const [name, state] = [...mk.querySelectorAll("span")].slice(1);
    expect(name).toHaveClass("min-w-0", "truncate");
    expect(state).toHaveClass("shrink-100", "truncate");
    expect(screen.getByRole("button", { name: /shopkube-staging-us-east-1: 1 warning/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Switch to colima/ })).toBeNull();
  });

  // Each button's name has what it shows, in its words (WCAG 2.5.3), then the whole state.
  it("says a cluster is for another token, or gives no access, rather than that it doesn't answer", () => {
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><OtherClusters current="colima" /></MemoryRouter></QueryClientProvider>);
    expect(screen.getByRole("button", { name: "Switch to test-other: Token for another cluster. You signed in with a token for another cluster, and it only works there." })).toHaveTextContent("test-other Token for another cluster");
    expect(screen.getByRole("button", { name: "Switch to test-viewer: No access. The API server answered but refused your user." })).toHaveTextContent("test-viewer No access");
    expect(screen.getByRole("button", { name: /^Switch to mk/ })).toHaveTextContent("mk Doesn't answer");
  });

  // At 390 px the ARN took the chip, and its state was cut off.
  it("names a cloud context by its cluster's name, with the whole name in its button's name and tooltip", () => {
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><OtherClusters current="colima" /></MemoryRouter></QueryClientProvider>);
    const arn = "arn:aws:eks:us-east-1:123456789012:cluster/prod-payments";
    expect(screen.getByRole("button", { name: `Switch to ${arn}: Doesn't answer. The API server didn't answer.` })).toHaveTextContent(/^prod-payments Doesn't answer$/);
    expect(screen.getAllByRole("tooltip", { hidden: true }).some((tip) => tip.textContent === `${arn}: The API server didn't answer.`)).toBe(true);
  });

  // In de and ja the chip read "pods, deployments und 11 weitere können nicht aufg…" at 1440.
  it("shows a long state as its short form, with the whole of it in the button's name and tooltip", () => {
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><OtherClusters current="colima" /></MemoryRouter></QueryClientProvider>);
    const chip = screen.getByRole("button", { name: "Switch to test-limited: Not fully checked. Can't list pods, deployments and 11 more cluster-wide" });
    expect(chip).toHaveTextContent("test-limited Not fully checked");
    expect(chip).not.toHaveAttribute("title");
    expect(screen.getAllByRole("tooltip", { hidden: true }).some((tip) => tip.textContent === "test-limited: Can't list pods, deployments and 11 more cluster-wide")).toBe(true);
  });
});
