// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import type { Row } from "@/kinds/types";
import type { Application } from "@/lib/applications";

import { AppRelated, relatedFacts } from "../AppRelated";

const app = (namespace: string, related: Application["related"]): Application => ({
  key: `${namespace}/web`, name: "web", namespace, components: [], services: [], ingresses: [], urls: [], podNames: [], related,
  pods: 0, readyPods: 0, restarts: 0, problems: [], health: "ok",
});

describe("AppRelated", () => {
  it("says an autoscaler's range and a budget's limit", () => {
    expect(relatedFacts("HorizontalPodAutoscaler", { metadata: { name: "web" }, spec: { minReplicas: 2, maxReplicas: 10 }, status: { currentReplicas: 3 } })).toBe("2 to 10 replicas · 3 now");
    expect(relatedFacts("HorizontalPodAutoscaler", { metadata: { name: "web" }, spec: { maxReplicas: 4 } })).toBe("1 to 4 replicas");
    expect(relatedFacts("PodDisruptionBudget", { metadata: { name: "web" }, spec: { minAvailable: "50%" }, status: { disruptionsAllowed: 1 } })).toBe("at least 50% available · 1 disruption allowed");
    expect(relatedFacts("ConfigMap", undefined)).toBeUndefined();
  });

  it("lists what else the application uses, by kind, with a link to each", () => {
    const hpa: Row = { obj: { metadata: { name: "web", namespace: "shop" }, spec: { minReplicas: 2, maxReplicas: 6 }, status: { currentReplicas: 2 } }, summary: { tone: "ok", state: "Active" } };
    render(
      <MemoryRouter>
        <AppRelated
          app={app("shop", [{ kind: "ConfigMap", name: "web-config" }, { kind: "HorizontalPodAutoscaler", name: "web" }, { kind: "Secret", name: "db" }, { kind: "PodDisruptionBudget", name: "web-pdb" }])}
          kinds={{}}
          rows={(kind, name) => (kind === "HorizontalPodAutoscaler" && name === "web" ? hpa : undefined)}
        />
      </MemoryRouter>,
    );
    const panel = screen.getByRole("region", { name: /Also part of it/ });
    expect(within(panel).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Autoscalers", "Disruption budgets", "ConfigMaps", "Secrets"]);
    expect(within(panel).getByRole("link", { name: "web" })).toHaveAttribute("href", expect.stringContaining("shop"));
    expect(within(panel).getByText("2 to 6 replicas · 2 now")).toBeInTheDocument();
  });

  it("shows nothing when there is nothing else", () => {
    const { container } = render(<MemoryRouter><AppRelated app={app("shop", [])} kinds={{}} rows={() => undefined} /></MemoryRouter>);
    expect(container).toBeEmptyDOMElement();
  });
});
