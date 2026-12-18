// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import type { Crd } from "@/lib/crd";
import { demoCrdVersions } from "@/lib/demo-data/crds";

import { CrdOverview } from "../CrdOverview";

const wrap = (ui: React.ReactNode) => (
  <QueryClientProvider client={new QueryClient()}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>
);

const crd: Crd = {
  metadata: { name: "verticalpodautoscalers.autoscaling.k8s.io" },
  spec: {
    group: "autoscaling.k8s.io",
    names: { kind: "VerticalPodAutoscaler", plural: "verticalpodautoscalers", singular: "verticalpodautoscaler", shortNames: ["vpa"] },
    scope: "Namespaced",
    versions: demoCrdVersions("verticalpodautoscalers.autoscaling.k8s.io", [{ name: "v1", served: true, storage: true }, { name: "v1beta2", served: true, storage: false }]),
  },
  status: {
    storedVersions: ["v1beta2", "v1"],
    conditions: [
      { type: "NamesAccepted", status: "True", reason: "NoConflicts" },
      { type: "Established", status: "True", reason: "InitialNamesAccepted" },
    ],
  },
};

describe("CrdOverview", () => {
  it("shows the kind with a link to its objects, the versions and the stored versions left to migrate", () => {
    render(wrap(<CrdOverview data={crd} />));
    expect(screen.getByRole("link", { name: "VerticalPodAutoscaler list" }).getAttribute("href")).toBe("/resources/verticalpodautoscalers.autoscaling.k8s.io");
    const versions = screen.getByRole("region", { name: "Versions" });
    expect(within(versions).getByText("Storage")).toBeTruthy();
    expect(within(versions).getByText("Deprecated")).toBeTruthy();
    expect(within(versions).getByText("autoscaling.k8s.io/v1beta2 API is deprecated")).toBeTruthy();
    expect(screen.getByText(/Objects are still stored as v1beta2, which isn't the storage version/)).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Conditions" })).getByText("Served")).toBeTruthy();
  });

  it("lists the printer columns of the chosen version", () => {
    render(wrap(<CrdOverview data={crd} />));
    const columns = screen.getByRole("region", { name: "Printer columns" });
    expect(within(columns).getByText("Mode")).toBeTruthy();
    expect(within(columns).getByText(".spec.updatePolicy.updateMode")).toBeTruthy();
    fireEvent.change(within(columns).getByRole("combobox", { name: "Version of the printer columns" }), { target: { value: "v1beta2" } });
    expect(within(columns).getByText("Mode")).toBeTruthy();
  });

  it("shows the schema as a tree that opens and searches", () => {
    render(wrap(<CrdOverview data={crd} />));
    const schema = screen.getByRole("region", { name: "Schema" });
    const fields = () => within(within(schema).getByRole("list", { name: "Fields of VerticalPodAutoscaler" })).getAllByRole("listitem").map((li) => li.querySelector("[title]")?.getAttribute("title"));
    // spec starts open.
    expect(fields()).toEqual(["apiVersion", "kind", "metadata", "spec", "spec.recommenders", "spec.resourcePolicy", "spec.targetRef", "spec.updatePolicy", "status"]);
    fireEvent.click(within(schema).getByRole("button", { name: "Expand spec.updatePolicy" }));
    expect(fields()).toContain("spec.updatePolicy.updateMode");
    expect(within(schema).getByText("One of")).toBeTruthy();

    fireEvent.change(within(schema).getByRole("searchbox", { name: "Search the fields of VerticalPodAutoscaler" }), { target: { value: "uncapped" } });
    expect(within(schema).getByText("1 field matches")).toBeTruthy();
    expect(fields()).toEqual(["status", "status.recommendation", "status.recommendation.containerRecommendations", "status.recommendation.containerRecommendations.uncappedTarget"]);
  });
});
