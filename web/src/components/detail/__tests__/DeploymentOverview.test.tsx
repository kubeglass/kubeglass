// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";
import type { Deployment } from "@/types/kubernetes";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const replicaSet = (hash: string, revision: number, created: string, image: string, replicas: number) => ({
  metadata: {
    name: `api-${hash}`, namespace: "shop", uid: hash, creationTimestamp: created,
    annotations: { "deployment.kubernetes.io/revision": String(revision) },
    ownerReferences: [{ apiVersion: "apps/v1", kind: "Deployment", name: "api", uid: "d", controller: true }],
  },
  spec: { replicas, template: { spec: { containers: [{ name: "app", image }] } } },
  status: { readyReplicas: replicas },
});

vi.mock("@/hooks/kube-query", async (orig) => ({
  ...(await orig<object>()),
  useReplicaSets: () => ({
    data: [
      // Revision 3 is a rollback to the first ReplicaSet, made two days ago.
      replicaSet("a1", 3, ago(2 * 1440), "shop:1.0", 2),
      replicaSet("b2", 2, ago(1440), "shop:1.1", 0),
    ],
  }),
}));
vi.mock("@/hooks/observability/useChanges", async (orig) => ({
  ...(await orig<object>()),
  useChanges: () => ({
    data: {
      since: ago(10),
      total: 2,
      changes: [
        { id: 2, time: ago(5), action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "shop", name: "api", source: "replicasets", revision: 3 },
        { id: 1, time: ago(1440), action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "shop", name: "api", source: "replicasets", revision: 2 },
      ],
    },
  }),
}));

import { DeploymentOverview } from "../DeploymentOverview";

describe("DeploymentOverview", () => {
  it("dates each revision when it rolled out, as the History tab does", () => {
    const deployment = {
      metadata: { name: "api", namespace: "shop", annotations: { "deployment.kubernetes.io/revision": "3" } },
      spec: { replicas: 2, template: { spec: { containers: [{ name: "app", image: "shop:1.0" }] } } },
      status: { readyReplicas: 2, updatedReplicas: 2, availableReplicas: 2 },
    } as unknown as Deployment;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter><DeploymentOverview data={deployment} /></MemoryRouter>
      </QueryClientProvider>,
    );
    const rows = screen.getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("#3");
    expect(rows[0]).toHaveTextContent("5m");
    expect(rows[0]).not.toHaveTextContent("2d");
    expect(rows[1]).toHaveTextContent("#2");
    expect(rows[1]).toHaveTextContent("24h");
  });

  // kubectl rollout pause stops the controller; the page said nothing, so a
  // restart or an image change seemed to do nothing.
  it("says when the Deployment is paused and that changes wait for a resume", () => {
    useAppStore.setState({ currentContext: "kind-dev" });
    const deployment = {
      metadata: { name: "api", namespace: "shop", annotations: { "deployment.kubernetes.io/revision": "3" } },
      spec: { replicas: 2, paused: true, template: { spec: { containers: [{ name: "app", image: "shop:1.0" }] } } },
      status: { readyReplicas: 2, updatedReplicas: 0, availableReplicas: 2 },
    } as unknown as Deployment;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter><DeploymentOverview data={deployment} /></MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText("Paused")).toBeInTheDocument();
    // The namespace and the cluster too: without them the command resumed another Deployment, or none.
    expect(screen.getByText(/kubectl --context 'kind-dev' rollout resume deployment 'api' -n 'shop'/)).toBeInTheDocument();
  });
});
