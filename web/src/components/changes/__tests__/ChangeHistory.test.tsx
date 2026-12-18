// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChangeEntry } from "@/hooks/observability/useChanges";

const { state } = vi.hoisted(() => ({
  state: { changes: [] as unknown[], since: "", readOnly: false, history: undefined as { state?: string; unread?: string[] } | undefined },
}));
vi.mock("@/hooks/operations/useChangeCommit", () => ({ useChangeCommit: () => undefined }));
vi.mock("@/hooks/security/usePermissions", async (orig) => ({ ...(await orig<object>()), useReadOnly: () => state.readOnly }));
vi.mock("@/hooks/observability/useChanges", async (orig) => ({
  ...(await orig<object>()),
  useChanges: () => ({ data: { changes: state.changes, total: state.changes.length, since: state.since, history: state.history }, isLoading: false }),
}));

import { ActionPill, ChangeFields } from "../ChangeFields";
import { ChangeMeta } from "../ChangeMeta";
import { ChangeRow } from "../ChangeRow";
import { ResourceChanges } from "../ResourceChanges";

const hourAgo = new Date(Date.now() - 3_600_000).toISOString();

const change = (extra: Partial<ChangeEntry>): ChangeEntry => ({
  id: 1, time: hourAgo, action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "shop", name: "api", ...extra,
});

const rollout = change({
  source: "replicasets", revision: 4, manager: "kubectl-set", cause: "deploy 1.2", revertible: true,
  fields: [{ path: "spec.template.spec.containers[app].image", old: "shop:1.1", new: "shop:1.2" }],
});
const helmUpgrade = change({
  group: "helm.sh", resource: "helmreleases", kind: "HelmRelease", name: "web", source: "helm", revision: 2, manager: "helm", noRevert: "helm",
  fields: [{ path: "chart", old: "podinfo-6.5.0", new: "podinfo-6.7.0" }, { path: "values.replicaCount" }],
});

function wrap(ui: ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.changes = [];
  state.since = "";
  state.readOnly = false;
  state.history = { state: "done" };
});

describe("a change from the cluster's records", () => {
  it("says its revision, where it was read and why, and can be reverted", () => {
    wrap(<ChangeMeta change={rollout} />);
    expect(screen.getByText("by kubectl-set · revision 4 · from the ReplicaSet history · cause: deploy 1.2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Revert change" })).toBeInTheDocument();
  });

  it("says why an older revision or a config write can't be reverted", () => {
    const { unmount } = wrap(<ChangeMeta change={{ ...rollout, revertible: false, noRevert: "superseded" }} />);
    expect(screen.getByText("Can't be reverted: a later revision changed the pod template again.")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    unmount();
    wrap(<ChangeMeta change={change({ resource: "configmaps", kind: "ConfigMap", source: "metadata", fieldsUnknown: true, noRevert: "unknown" })} />);
    expect(screen.getByText("Can't be reverted: the cluster's records don't say what it held before.")).toBeInTheDocument();
    expect(screen.getByText("from the object's metadata")).toBeInTheDocument();
  });

  it("says why folded updates that removed a field and set it again can't be reverted", () => {
    wrap(<ChangeMeta change={change({ resource: "configmaps", kind: "ConfigMap", manager: "curl", automatic: true, count: 5, revertible: false, noRevert: "folded" })} />);
    expect(screen.getByText("Can't be reverted: one of the updates it stands for removed a field that holds other fields, such as a ConfigMap's data, and a later one set it again.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revert change" })).not.toBeInTheDocument();
  });

  it("sends a Helm release's change to the release history to roll back", () => {
    wrap(<ChangeMeta change={helmUpgrade} />);
    expect(screen.getByRole("link", { name: "Roll back from the release history" })).toHaveAttribute("href", "/apps?tab=helm&release=shop%2Fweb&view=history");
  });

  it("offers nothing to undo in read-only mode", () => {
    state.readOnly = true;
    wrap(<ChangeMeta change={helmUpgrade} />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("says when the values before aren't known, and what a Helm release did", () => {
    const { unmount } = wrap(<ChangeFields change={change({ source: "metadata", fieldsUnknown: true })} />);
    expect(screen.getByText("Values before this change aren't known")).toBeInTheDocument();
    unmount();
    const same = wrap(<ChangeFields change={{ ...helmUpgrade, fields: [] }} />);
    expect(screen.getByText("Same chart and values")).toBeInTheDocument();
    same.unmount();
    wrap(<ChangeFields change={helmUpgrade} />);
    expect(screen.getByText("Chart")).toBeInTheDocument();
    expect(screen.getByText("Value replicaCount")).toBeInTheDocument();
    // A release's values are named, never shown.
    expect(screen.getByText("Value not kept")).toBeInTheDocument();
  });

  it("calls a Helm release's revisions installs and upgrades", () => {
    render(<><ActionPill action="created" kind="HelmRelease" /><ActionPill action="updated" kind="HelmRelease" /><ActionPill action="updated" kind="Deployment" /></>);
    expect(screen.getByText("Installed")).toBeInTheDocument();
    expect(screen.getByText("Upgraded")).toBeInTheDocument();
    expect(screen.getByText("Changed")).toBeInTheDocument();
  });
});

describe("ChangeRow", () => {
  it("links a release's change to its history and says where it was read", () => {
    wrap(<ul><li><ChangeRow change={helmUpgrade} /></li><li><ChangeRow change={rollout} /></li></ul>);
    expect(screen.getByRole("link", { name: "HelmRelease/web" })).toHaveAttribute("href", "/apps?tab=helm&release=shop%2Fweb&view=history&ns=all");
    expect(screen.getByText("Chart: podinfo 6.5.0 → 6.7.0; Value replicaCount changed", { exact: false })).toBeInTheDocument();
    expect(screen.getByText("· from the Helm release history", { exact: false })).toBeInTheDocument();
    expect(screen.getByText("· from the ReplicaSet history", { exact: false })).toBeInTheDocument();
  });

  it("strikes through what was deleted instead of linking to it", () => {
    wrap(<ChangeRow change={{ ...helmUpgrade, action: "deleted", fields: [] }} />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByText("HelmRelease/web")).toHaveClass("line-through");
    expect(screen.getByText("Uninstalled", { exact: false })).toBeInTheDocument();
  });
});

describe("ResourceChanges", () => {
  it("says a workload's rollouts come from the cluster's records, and lists them", () => {
    state.since = new Date(Date.now() - 30 * 60_000).toISOString();
    state.changes = [rollout, change({ id: 2, action: "created", source: "metadata", time: new Date(Date.now() - 86_400_000).toISOString() })];
    wrap(<ResourceChanges kind="Deployment" namespace="shop" name="api" />);
    expect(screen.getByText(/Its rollouts come from the cluster's revision history; KubeGlass adds the other changes it records while it runs, from 30m ago\./)).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("Image of app")).toBeInTheDocument();
  });

  it("says what the records hold for config, and only KubeGlass's record for other kinds", () => {
    state.since = new Date(Date.now() - 30 * 60_000).toISOString();
    const { unmount } = wrap(<ResourceChanges kind="ConfigMap" namespace="shop" name="cfg" />);
    expect(screen.getByText(/The cluster's records say when it was created and last written/)).toBeInTheDocument();
    expect(screen.getByText("Nothing in the cluster's records, and no changes recorded since then.")).toBeInTheDocument();
    unmount();
    wrap(<ResourceChanges kind="Service" namespace="shop" name="web" />);
    expect(screen.getByText("Changes KubeGlass recorded to this object, newest first. The record starts 30m ago.")).toBeInTheDocument();
    expect(screen.getByText("No changes recorded since then.")).toBeInTheDocument();
  });

  it("doesn't claim the cluster's records were read before they were, or when they couldn't be", () => {
    state.since = new Date(Date.now() - 30 * 60_000).toISOString();
    state.history = { state: "reading" };
    const reading = wrap(<ResourceChanges kind="Deployment" namespace="shop" name="api" />);
    expect(screen.getByText(/KubeGlass is still reading its rollouts/)).toBeInTheDocument();
    expect(screen.getByText(/Nothing yet: KubeGlass is still reading/)).toBeInTheDocument();
    reading.unmount();
    state.history = { state: "done", unread: ["replicasets"] };
    const unread = wrap(<ResourceChanges kind="Deployment" namespace="shop" name="api" />);
    expect(screen.getByText(/It couldn't read ReplicaSets from the cluster's records/)).toBeInTheDocument();
    expect(screen.getByText("No changes recorded since then.")).toBeInTheDocument();
    unread.unmount();
    // A server that doesn't read the records says only what it recorded.
    state.history = undefined;
    wrap(<ResourceChanges kind="Deployment" namespace="shop" name="api" />);
    expect(screen.getByText("Changes KubeGlass recorded to this object, newest first. The record starts 30m ago.")).toBeInTheDocument();
  });

  it("says when a rollout's time is worked out", () => {
    state.changes = [{ ...rollout, time: new Date(Date.now() - 3 * 86_400_000).toISOString(), timeEstimated: true }];
    wrap(<ResourceChanges kind="Deployment" namespace="shop" name="api" />);
    expect(screen.getByText("about 3d ago")).toBeInTheDocument();
  });
});
