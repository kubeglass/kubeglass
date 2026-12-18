// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The Roll back dialog dated each revision by when its ReplicaSet was made,
 * and the Overview by when it rolled out: a rollout back to an earlier
 * template reuses that ReplicaSet, so the current revision read 2d2h in
 * the dialog and 31m on the page behind it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChangeEntry } from "@/hooks/observability/useChanges";
import type { Deployment } from "@/types/kubernetes";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const rs = (hash: string, revision: number, created: string, owner = "d1") => ({
  metadata: {
    name: `crashy-${hash}`, namespace: "shop", uid: hash, creationTimestamp: created,
    annotations: { "deployment.kubernetes.io/revision": String(revision) },
    ownerReferences: [{ kind: "Deployment", name: "crashy", uid: owner }],
  },
  spec: { replicas: 1, template: { spec: { containers: [{ name: "app", image: "busybox:1.36" }] } } },
  status: { readyReplicas: 1 },
});
const replicaSets = [rs("7b88b5d87c", 6, ago(2 * 1440 + 120)), rs("666564645", 5, ago(2 * 1440 + 180)), rs("5f9d", 4, ago(4 * 1440))];
const change = (revision: number, minutes: number, extra: Partial<ChangeEntry> = {}): ChangeEntry => ({
  id: revision, time: ago(minutes), action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "shop", name: "crashy", uid: "d1", revision, ...extra,
});
const history = vi.hoisted(() => ({ changes: [] as ChangeEntry[], asked: [] as Array<{ enabled?: boolean }> }));
vi.mock("@/hooks/kube-query", async (orig) => ({ ...(await orig<object>()), useReplicaSets: () => ({ isLoading: false, data: replicaSets }) }));
vi.mock("@/hooks/observability/useChanges", async (orig) => ({
  ...(await orig<object>()),
  useChanges: (_q: unknown, opts?: { enabled?: boolean }) => {
    history.asked.push(opts ?? {});
    return { data: opts?.enabled === false ? undefined : { since: ago(5000), total: history.changes.length, changes: history.changes } };
  },
}));
vi.mock("@/components/dialogs/GuardNotices", () => ({ useGuard: () => ({ notices: [] }), GuardNotices: () => null }));

import { DeploymentOverview } from "../DeploymentOverview";
import { RollbackDialog } from "../RollbackDialog";

const wrap = (ui: React.ReactNode) => <QueryClientProvider client={new QueryClient()}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>;
const dialog = (open = true) => wrap(<RollbackDialog open={open} onClose={() => {}} namespace="shop" name="crashy" currentRevision={6} metadata={{ uid: "d1" }} onDone={() => {}} />);
const row = (revision: number) => screen.getByRole("radio", { name: new RegExp(`Revision ${revision}`) }).closest("label")!;

describe("when each revision rolled out", () => {
  beforeEach(() => {
    // Newest first, as the server lists them; an earlier object of the name had a revision 5 of its own.
    history.changes = [change(6, 31), change(5, 3000, { timeEstimated: true }), change(5, 9000, { uid: "old" })];
    history.asked = [];
  });

  it("is the same in the Roll back dialog as on the Overview", () => {
    const dep = {
      metadata: { name: "crashy", namespace: "shop", uid: "d1", annotations: { "deployment.kubernetes.io/revision": "6" } },
      spec: { replicas: 1 }, status: { readyReplicas: 1, updatedReplicas: 1, availableReplicas: 1 },
    } as unknown as Deployment;
    const { unmount } = render(wrap(<DeploymentOverview data={dep} />));
    expect(screen.getByText("#6").closest("li")!.textContent).toContain("31m");
    unmount();
    render(dialog());
    expect(row(6).textContent).toContain("31m");
    expect(row(6).textContent).not.toContain("2d2h");
  });

  it("says about for a time the history estimated, and falls back to the ReplicaSet's age", () => {
    render(dialog());
    expect(row(5).textContent).toContain("~2d2h");
    expect(row(5).querySelector("[title]")).toHaveAttribute("title", "about 2d2h");
    // No change recorded for revision 4.
    expect(row(4).textContent).toContain("4d");
  });

  // It lost AgeText's title with the exact time, and its color by age.
  it("gives the exact time on hover, and the age its color", () => {
    render(dialog());
    const at = history.changes[0]!.time;
    const age = [...row(6).querySelectorAll("[title]")].find((e) => e.textContent === "31m")!;
    expect(age).toHaveAttribute("title", at);
    expect(age).toHaveClass("text-content");
    const old = [...row(4).querySelectorAll("[title]")].find((e) => e.textContent === "4d")!;
    expect(old).toHaveClass("text-content-tertiary");
  });

  it("asks for the history only while the dialog is open", () => {
    render(dialog(false));
    expect(history.asked.length).toBeGreaterThan(0);
    expect(history.asked.every((o) => o.enabled === false)).toBe(true);
  });
});
