// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The Rollout bar went by the Deployment's readyReplicas, which counts the
 * old ReplicaSet's pods: a surge rollout stuck on an image it can't pull
 * showed a full green bar while the new revision had no pod ready.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Deployment } from "@/types/kubernetes";

const sets = vi.hoisted(() => ({ list: [] as unknown[] }));
const replicaSet = (hash: string, revision: number, image: string, replicas: number, ready: number) => ({
  metadata: {
    name: `web-${hash}`, namespace: "shop", uid: hash, creationTimestamp: new Date().toISOString(),
    annotations: { "deployment.kubernetes.io/revision": String(revision) },
    ownerReferences: [{ apiVersion: "apps/v1", kind: "Deployment", name: "web", uid: "d", controller: true }],
  },
  spec: { replicas, template: { spec: { containers: [{ name: "app", image }] } } },
  status: { replicas, readyReplicas: ready },
});

vi.mock("@/hooks/kube-query", async (orig) => ({ ...(await orig<object>()), useReplicaSets: () => ({ data: sets.list }) }));
vi.mock("@/hooks/observability/useChanges", async (orig) => ({ ...(await orig<object>()), useChanges: () => ({ data: undefined }) }));

import { DeploymentOverview } from "../DeploymentOverview";

const deployment = (status: Record<string, unknown>, generation = 2) => ({
  metadata: { name: "web", namespace: "shop", uid: "d", generation, annotations: { "deployment.kubernetes.io/revision": "2" } },
  spec: { replicas: 1, strategy: { type: "RollingUpdate" } },
  status: { observedGeneration: 2, ...status },
}) as unknown as Deployment;

// What the controller reports for one replica after set image to a tag that doesn't exist.
const stuck = {
  replicas: 2, readyReplicas: 1, updatedReplicas: 1, availableReplicas: 1, unavailableReplicas: 1,
  conditions: [
    { type: "Available", status: "True", reason: "MinimumReplicasAvailable" },
    { type: "Progressing", status: "False", reason: "ProgressDeadlineExceeded" },
  ],
};

function renderIt(d: Deployment) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter><DeploymentOverview data={d} /></MemoryRouter>
    </QueryClientProvider>,
  );
  return screen.getByTestId("rollout-bar");
}

beforeEach(() => {
  sets.list = [replicaSet("new", 2, "web:missing", 1, 0), replicaSet("old", 1, "web:1.0", 1, 1)];
});

describe("DeploymentOverview's Rollout bar", () => {
  it("fills from the current revision's ReplicaSet and is red once the rollout passed its deadline", () => {
    const bar = renderIt(deployment(stuck));
    expect(bar).toHaveStyle({ width: "0%" });
    expect(bar).toHaveClass("bg-status-error");
    expect(screen.getByText("1 ready pod runs an older revision")).toBeInTheDocument();
  });

  it("is amber while the new revision has fewer ready pods than wanted", () => {
    const progressing = { ...stuck, conditions: [{ type: "Progressing", status: "True", reason: "ReplicaSetUpdated" }] };
    const bar = renderIt(deployment(progressing));
    expect(bar).toHaveClass("bg-status-warning");
    expect(bar).toHaveStyle({ width: "0%" });
  });

  it("is full and green once the rollout is complete, as kubectl rollout status says", () => {
    sets.list = [replicaSet("new", 2, "web:1.1", 1, 1), replicaSet("old", 1, "web:1.0", 0, 0)];
    const bar = renderIt(deployment({ replicas: 1, readyReplicas: 1, updatedReplicas: 1, availableReplicas: 1, conditions: [{ type: "Progressing", status: "True", reason: "NewReplicaSetAvailable" }] }));
    expect(bar).toHaveClass("bg-status-success");
    expect(bar).toHaveStyle({ width: "100%" });
    expect(screen.queryByText(/older revision/)).toBeNull();
  });

  it("goes by the Deployment's status until its ReplicaSets have loaded", () => {
    sets.list = [];
    const bar = renderIt(deployment(stuck));
    expect(bar).toHaveStyle({ width: "0%" });
    expect(bar).toHaveClass("bg-status-error");
  });
});
