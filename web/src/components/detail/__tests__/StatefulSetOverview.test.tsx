// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import type { StatefulSet } from "@/types/kubernetes";

import { StatefulSetOverview } from "../StatefulSetOverview";

const statefulSet = (strategy: string, updateRevision: string, updatedReplicas = 1, replicas = 3) => ({
  metadata: { name: "db", namespace: "shop" },
  spec: { replicas, serviceName: "db", selector: { matchLabels: { app: "db" } }, updateStrategy: { type: strategy } },
  status: { replicas, readyReplicas: replicas, currentReplicas: replicas - updatedReplicas, updatedReplicas, currentRevision: "db-1", updateRevision },
}) as unknown as StatefulSet;

const show = (data: StatefulSet) => render(
  <QueryClientProvider client={new QueryClient()}>
    <MemoryRouter><StatefulSetOverview data={data} /></MemoryRouter>
  </QueryClientProvider>,
);

describe("StatefulSetOverview", () => {
  // A restart changes the template; with OnDelete no pod takes it until it is deleted.
  it("says how many pods run an older template when they change only on delete", () => {
    show(statefulSet("OnDelete", "db-2"));
    expect(screen.getByText("1 of 3 pods run the latest template. With the OnDelete update strategy, the others change only when they are deleted.")).toBeInTheDocument();
  });

  // The controller moves currentRevision on only for RollingUpdate, so with
  // OnDelete it stays behind after every pod was replaced (seen on k3s 1.35).
  it("says nothing once every pod runs the latest template, though the revisions still differ", () => {
    show(statefulSet("OnDelete", "db-2", 2, 2));
    expect(screen.queryByText(/OnDelete update strategy/)).toBeNull();
  });

  it("says nothing of it while a rolling update replaces them", () => {
    show(statefulSet("RollingUpdate", "db-2"));
    expect(screen.queryByText(/OnDelete update strategy/)).toBeNull();
  });
});
