// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";

import { ClusterTag } from "../ClusterTag";

vi.mock("@/hooks/kube-query", () => ({
  useContexts: () => ({ data: [{ name: "arn:aws:eks:us-east-1:1:cluster/team", displayName: "Team" }, { name: "kind-dev" }] }),
}));

describe("ClusterTag", () => {
  beforeEach(() => {
    useAppStore.setState({ clusterMarks: { "gke_shop_europe-west1_prod": { displayName: "Shop prod" } } });
  });

  it("shows the name the user gave a cluster, with the context as its tooltip", () => {
    render(<ClusterTag name="gke_shop_europe-west1_prod" />);
    expect(screen.getByText("Shop prod")).toBeInTheDocument();
    expect(screen.getByTitle("gke_shop_europe-west1_prod")).toHaveTextContent("Shop prod");
  });

  it("shows the name Headlamp gave it in the kubeconfig", () => {
    render(<ClusterTag name="arn:aws:eks:us-east-1:1:cluster/team" />);
    expect(screen.getByTitle("arn:aws:eks:us-east-1:1:cluster/team")).toHaveTextContent("Team");
  });

  it("shows the context in monospace when the cluster has no other name", () => {
    render(<ClusterTag name="kind-dev" />);
    expect(screen.getByText("kind-dev")).toHaveClass("font-mono");
  });
});
