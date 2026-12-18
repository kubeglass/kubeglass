// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const lists = vi.hoisted(() => ({ replicaSets: undefined as object[] | undefined, pods: undefined as object[] | undefined }));
vi.mock("@/hooks/kube-query", () => ({
  useReplicaSets: (_ns: string, opts?: { enabled?: boolean }) => ({ data: opts?.enabled === false ? undefined : lists.replicaSets }),
  usePods: (_ns: string, opts?: { enabled?: boolean }) => ({ data: opts?.enabled === false ? undefined : lists.pods }),
}));

import { GoneBanner } from "../GoneBanner";

const rsOwner = [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: "web-7f9c", controller: true }];
const pod = (name: string, rs: string, created: string, extra: object = {}) => ({
  metadata: { name, creationTimestamp: created, labels: { "pod-template-hash": rs.split("-").pop() }, ownerReferences: [{ kind: "ReplicaSet", name: rs, controller: true }], ...extra },
  spec: { containers: [{ name: "app" }] },
});

function banner(search: string, props: Partial<Parameters<typeof GoneBanner>[0]> = {}) {
  render(
    <MemoryRouter initialEntries={[`/resources/pods/shop/web-7f9c-abcde${search}`]}>
      <GoneBanner kind="Pod" name="web-7f9c-abcde" namespace="shop" owners={rsOwner} back={{ label: "Pods", path: "/resources/pods" }} {...props} />
    </MemoryRouter>,
  );
}

// A deleted pod's banner opened its ReplicaSet's Overview, from its Logs tab too, and nothing led to the pod that replaced it.
describe("GoneBanner for a pod", () => {
  beforeEach(() => {
    lists.replicaSets = [{ metadata: { name: "web-7f9c", ownerReferences: [{ apiVersion: "apps/v1", kind: "Deployment", name: "web", controller: true }] } }];
    lists.pods = [
      pod("web-7f9c-older", "web-7f9c", "2026-12-01T00:00:00Z"),
      pod("web-8a1b-newer", "web-8a1b", "2026-12-02T00:00:00Z"),
      pod("web-8a1b-going", "web-8a1b", "2026-12-03T00:00:00Z", { deletionTimestamp: "2026-12-03T01:00:00Z" }),
      pod("api-1234-x", "api-1234", "2026-12-04T00:00:00Z"),
    ];
  });

  it("opens the Deployment its ReplicaSet belongs to, on the same tab, and its newest pod with the container", () => {
    banner("?tab=logs&container=app");
    expect(screen.getByRole("link", { name: "Open Deployment web" })).toHaveAttribute("href", "/resources/deployments/shop/web?tab=logs");
    // Not one being deleted, nor another workload's.
    expect(screen.getByRole("link", { name: "Open the newest pod, web-8a1b-newer" })).toHaveAttribute("href", "/resources/pods/shop/web-8a1b-newer?tab=logs&container=app");
  });

  it("takes the Deployment from the pod's pod-template-hash label without reading the ReplicaSets", () => {
    lists.replicaSets = [];
    banner("", { labels: { "pod-template-hash": "7f9c" } });
    expect(screen.getByRole("link", { name: "Open Deployment web" })).toHaveAttribute("href", "/resources/deployments/shop/web");
  });

  it("drops a tab the owner's page doesn't have, and keeps the ReplicaSet when its owner is unknown", () => {
    lists.replicaSets = [];
    lists.pods = [];
    banner("?tab=shell");
    expect(screen.getByRole("link", { name: "Open ReplicaSet web-7f9c" })).toHaveAttribute("href", "/resources/replicasets/shop/web-7f9c");
    expect(screen.queryByRole("link", { name: /newest pod/ })).toBeNull();
  });
});
