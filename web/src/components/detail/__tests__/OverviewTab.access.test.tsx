// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A Role's, ClusterRole's, RoleBinding's, ClusterRoleBinding's, Namespace's
 * and EndpointSlice's Overview had nothing but its metadata: what a binding
 * grants to whom, a role's rules, a slice's endpoints were in the YAML only.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { Row } from "@/kinds/types";

vi.mock("@/hooks/security/useCanI", () => ({ useCanI: () => false }));
vi.mock("@/hooks/resources/useXray", () => ({ useXray: () => ({ data: undefined, isPending: false }) }));
vi.mock("@/hooks/kube-query", async (orig) => ({
  ...(await orig<object>()),
  useResourceEvents: () => ({ data: [], isPending: false, isError: false }),
}));
vi.mock("@/components/detail/RelatedEntitiesCard", () => ({ RelatedEntitiesCard: () => null }));
vi.mock("@/components/detail/UsedByCard", () => ({ UsedByCard: () => null }));
vi.mock("@/components/extensions/ExtensionPanels", () => ({ ExtensionPanels: () => null }));
const lists = vi.hoisted((): { rows: Record<string, Row[]> } => ({ rows: {} }));
vi.mock("@/kinds/useObjects", async (orig) => ({
  ...(await orig<object>()),
  useObjects: (kind: { resource: string } | undefined) => ({ data: kind ? { rows: lists.rows[kind.resource] ?? [] } : undefined, error: null, isLoading: false }),
}));

import { OverviewTab } from "../OverviewTab";

const RBAC = "rbac.authorization.k8s.io/v1";

function overview(kind: string, data: unknown, namespace = "shop") {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <OverviewTab kind={kind} namespace={namespace} name={(data as { metadata: { name: string } }).metadata.name} resourceData={data as never} onShowEvents={() => {}} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("OverviewTab of the RBAC kinds", () => {
  it("shows a RoleBinding's role and subjects, linked", () => {
    overview("rolebinding", {
      apiVersion: RBAC, kind: "RoleBinding", metadata: { name: "viewer-view", namespace: "shop", uid: "b1" },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "view" },
      subjects: [{ kind: "ServiceAccount", name: "viewer" }, { kind: "Group", name: "devs", apiGroup: "rbac.authorization.k8s.io" }],
    });
    expect(screen.getByRole("link", { name: "ClusterRole/view" })).toHaveAttribute("href", "/resources/clusterroles/view");
    const subjects = screen.getByRole("table", { name: "Subjects" });
    const rows = within(subjects).getAllByRole("row").slice(1);
    expect(rows.map((r) => r.textContent)).toEqual(["ServiceAccountviewershop", "Groupdevs"]);
    expect(within(rows[0]!).getByRole("link", { name: "viewer" })).toHaveAttribute("href", "/resources/serviceaccounts/shop/viewer");
  });

  it("lists a ClusterRole's rules as kubectl describe does, a row per resource and URL, and says it is aggregated", () => {
    overview("clusterrole", {
      apiVersion: RBAC, kind: "ClusterRole", metadata: { name: "deployer", uid: "c1" },
      rules: [
        { apiGroups: ["apps"], resources: ["deployments", "deployments/scale"], verbs: ["get", "patch"] },
        { apiGroups: [""], resources: ["configmaps"], resourceNames: ["settings"], verbs: ["get"] },
        { nonResourceURLs: ["/healthz"], verbs: ["get"] },
      ],
      aggregationRule: { clusterRoleSelectors: [{ matchLabels: { "rbac.example.com/aggregate-to-deployer": "true" } }] },
    }, "");
    const rules = screen.getByRole("table", { name: "Rules" });
    expect(within(rules).getAllByRole("row").slice(1).map((r) => [...(r as HTMLTableRowElement).cells].map((c) => c.textContent))).toEqual([
      ["deployments.apps/scale", "", "get, patch"],
      ["deployments.apps", "", "get, patch"],
      ["/healthz", "", "get"],
      ["configmaps", "settings", "get"],
    ]);
    expect(screen.getByRole("heading", { name: "4 rules" })).toBeInTheDocument();
    expect(screen.getByText(/rbac.example.com\/aggregate-to-deployer=true/)).toBeInTheDocument();
  });
});

describe("OverviewTab of a Namespace and an EndpointSlice", () => {
  it("shows a Namespace's phase, its quotas with their fullest use, and its limit ranges", () => {
    lists.rows = {
      resourcequotas: [{ obj: { apiVersion: "v1", kind: "ResourceQuota", metadata: { name: "compute", namespace: "shop", uid: "q1" }, status: { hard: { "requests.cpu": "4" }, used: { "requests.cpu": "3" } } } }],
      limitranges: [{ obj: { apiVersion: "v1", kind: "LimitRange", metadata: { name: "defaults", namespace: "shop", uid: "l1" } } }],
    };
    overview("namespace", { apiVersion: "v1", kind: "Namespace", metadata: { name: "shop", uid: "n1" }, status: { phase: "Active" } }, "");
    expect(screen.getByText("Active")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "compute" })).toHaveAttribute("href", "/resources/resourcequotas/shop/compute");
    expect(screen.getByText("requests.cpu 3 of 4 (75%)")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "defaults" })).toHaveAttribute("href", "/resources/limitranges/shop/defaults");
  });

  it("lists an EndpointSlice's ports and endpoints, with their state and pods", () => {
    overview("endpointslice", {
      apiVersion: "discovery.k8s.io/v1", kind: "EndpointSlice", metadata: { name: "web-9jfpb", namespace: "shop", uid: "e1" },
      addressType: "IPv4",
      ports: [{ name: "http", port: 8080, protocol: "TCP" }],
      endpoints: [
        { addresses: ["10.42.0.12"], conditions: { ready: true, serving: true, terminating: false }, targetRef: { kind: "Pod", name: "web-1", namespace: "shop" }, nodeName: "colima" },
        { addresses: ["10.42.0.13"], conditions: { ready: false, serving: true, terminating: true }, targetRef: { kind: "Pod", name: "web-2", namespace: "shop" }, nodeName: "colima" },
      ],
    });
    expect(screen.getByText("http 8080/TCP")).toBeInTheDocument();
    const endpoints = screen.getByRole("table", { name: "Endpoints" });
    const rows = within(endpoints).getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent(/10\.42\.0\.12.*Ready.*web-1.*colima/);
    expect(rows[1]).toHaveTextContent(/10\.42\.0\.13.*Terminating.*web-2/);
    expect(within(rows[0]!).getByRole("link", { name: "web-1" })).toHaveAttribute("href", "/resources/pods/shop/web-1");
  });
});
