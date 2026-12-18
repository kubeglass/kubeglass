// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Service to endpoints: the Service page linked its Endpoints, whose page
 * showed only Metadata, as Endpoints is a discovered kind there, and nothing
 * on the Service showed its addresses or linked its EndpointSlices.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { KindDef, Row } from "@/kinds/types";

/** What each kind's list answers, by resource, with the scope it was asked for. */
interface Lists { rows: Record<string, Row[]>; error: Record<string, unknown>; asked: { resource?: string; namespace?: string; labelSelector?: string }[] }
const { canI, xray, objects } = vi.hoisted((): { canI: ReturnType<typeof vi.fn>; xray: ReturnType<typeof vi.fn>; objects: Lists } => ({
  canI: vi.fn(),
  xray: vi.fn(),
  objects: { rows: {}, error: {}, asked: [] },
}));

vi.mock("@/hooks/security/useCanI", () => ({ useCanI: canI }));
vi.mock("@/hooks/resources/useXray", () => ({ useXray: xray }));
vi.mock("@/hooks/kube-query", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, useResourceEvents: () => ({ data: [], isPending: false, isError: false }), usePodsReader: () => () => [] };
});
vi.mock("@/kinds/useObjects", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useObjects: (kind: KindDef | undefined, scope: { namespace?: string; labelSelector?: string } = {}) => {
    objects.asked.push({ resource: kind?.resource, ...scope });
    const rows = kind ? objects.rows[kind.resource] : undefined;
    const error = kind ? objects.error[kind.resource] ?? null : null;
    return { data: rows && { rows }, isLoading: !rows && !error, error, live: true, pollMs: 30_000, updatedAt: 0, refetch: () => {} };
  },
}));
vi.mock("@/components/detail/RelatedEntitiesCard", () => ({ RelatedEntitiesCard: () => null }));
vi.mock("@/components/detail/UsedByCard", () => ({ UsedByCard: () => null }));
// The pods card says what it was asked to list.
vi.mock("@/components/detail/PodsCard", () => ({
  PodsCard: (props: { selector?: unknown; every?: boolean; note?: string }) => <div><span data-testid="pods-card">{JSON.stringify({ selector: props.selector, every: props.every })}</span>{props.note && <p>{props.note}</p>}</div>,
}));
vi.mock("@/components/detail/ContainersCard", () => ({ ContainersCard: () => null }));
vi.mock("@/components/detail/UsageChart", () => ({ UsageChart: () => null }));
vi.mock("@/components/detail/PodEnvViewer", () => ({ PodEnvViewer: () => null, podEnvContainers: () => [] }));
vi.mock("@/components/troubleshoot/TroubleshootPanel", () => ({ TroubleshootPanel: () => null }));
vi.mock("@/components/extensions/ExtensionPanels", () => ({ ExtensionPanels: () => null }));

import { ApiError } from "@/lib/api";

import { OverviewTab } from "../OverviewTab";

function renderTab(props: Partial<Omit<Parameters<typeof OverviewTab>[0], "resourceData">> & { resourceData: unknown }) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <OverviewTab kind="service" namespace="shop" name="web" onShowEvents={() => {}} {...props} resourceData={props.resourceData as never} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const slice = (name: string, endpoints: unknown[], ports = [{ name: "http", port: 8080, protocol: "TCP" }]): Row => ({
  obj: { apiVersion: "discovery.k8s.io/v1", kind: "EndpointSlice", metadata: { name, namespace: "shop", uid: name, labels: { "kubernetes.io/service-name": "web" } }, addressType: "IPv4", ports, endpoints },
});
const service = (spec: Record<string, unknown> = { selector: { app: "web" }, ports: [{ name: "http", port: 80, targetPort: 8080, protocol: "TCP" }] }) => ({
  apiVersion: "v1", kind: "Service", metadata: { name: "web", namespace: "shop", uid: "svc" }, spec,
});

beforeEach(() => {
  canI.mockReturnValue(false);
  xray.mockReturnValue({ data: undefined, isPending: false });
  objects.rows = {};
  objects.error = {};
  objects.asked = [];
});

describe("an Endpoints object's Overview", () => {
  it("shows its addresses, though Endpoints is a kind found by discovery", () => {
    const data = {
      apiVersion: "v1", kind: "Endpoints", metadata: { name: "web", namespace: "shop", uid: "ep" },
      subsets: [{ addresses: [{ ip: "10.42.0.56", targetRef: { kind: "Pod", name: "web-84f79584ff-s44dh" } }], notReadyAddresses: [{ ip: "10.42.0.57", targetRef: { kind: "Pod", name: "web-84f79584ff-r7pwn" } }], ports: [{ port: 80, protocol: "TCP" }] }],
    };
    // The page's kind for every discovered kind is "customresource".
    renderTab({ kind: "customresource", resource: "endpoints", group: "", resourceData: data });
    expect(screen.getByText("10.42.0.56 (web-84f79584ff-s44dh)")).toBeInTheDocument();
    expect(screen.getByText("10.42.0.57 (web-84f79584ff-r7pwn)")).toBeInTheDocument();
    expect(screen.getByText("1 of 2 ready")).toBeInTheDocument();
  });
});

describe("a Service's Overview", () => {
  it("lists its endpoints from its EndpointSlices: addresses, ports, state, pods and nodes, and links the slices", () => {
    objects.rows.endpointslices = [
      slice("web-abcde", [
        { addresses: ["10.42.0.56"], conditions: { ready: true }, targetRef: { kind: "Pod", name: "web-1", namespace: "shop" }, nodeName: "colima" },
        { addresses: ["10.42.0.57"], conditions: { ready: false }, targetRef: { kind: "Pod", name: "web-2", namespace: "shop" }, nodeName: "colima" },
      ]),
    ];
    renderTab({ resourceData: service() });
    expect(objects.asked).toContainEqual({ resource: "endpointslices", namespace: "shop", labelSelector: "kubernetes.io/service-name=web" });
    const card = screen.getByRole("region", { name: "Endpoints" });
    expect(within(card).getByText("1 of 2 ready")).toBeInTheDocument();
    const rows = within(card).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("10.42.0.56");
    expect(rows[0]).toHaveTextContent("http 8080/TCP");
    expect(rows[0]).toHaveTextContent("Ready");
    expect(within(rows[0]!).getByRole("link", { name: "web-1" })).toHaveAttribute("href", "/resources/pods/shop/web-1");
    expect(rows[0]).toHaveTextContent("colima");
    expect(rows[1]).toHaveTextContent("Not ready");
    expect(within(card).getByRole("link", { name: "web-abcde" })).toHaveAttribute("href", "/resources/endpointslices/shop/web-abcde");
  });

  // axe's target-size (WCAG 2.5.8) failed the pod page: its policies' links were 16 px tall.
  it("gives every link on its Endpoints card a target 24 px tall", () => {
    objects.rows.endpointslices = [slice("web-abcde", [{ addresses: ["10.42.0.56"], conditions: { ready: true }, targetRef: { kind: "Pod", name: "web-1", namespace: "shop" } }])];
    renderTab({ resourceData: service() });
    const links = within(screen.getByRole("region", { name: "Endpoints" })).getAllByRole("link");
    expect(links.map((l) => l.textContent)).toEqual(["web-1", "web-abcde"]);
    for (const link of links) expect(link).toHaveClass("inline-flex", "min-h-6", "items-center");
  });

  it("says why it has none: no pod matches its selector, or it has none", () => {
    objects.rows.endpointslices = [slice("web-abcde", [])];
    const { unmount } = renderTab({ resourceData: service() });
    expect(screen.getByText("No endpoints: no ready pod matches the selector, so requests to web fail.")).toBeInTheDocument();
    unmount();
    objects.rows.endpointslices = [];
    renderTab({ resourceData: service({ ports: [{ port: 80 }] }) });
    expect(screen.getByText("No endpoints. A Service without a selector sends requests to the endpoints set on its EndpointSlices, and it has none.")).toBeInTheDocument();
  });

  it("says when the user may not list its EndpointSlices", () => {
    objects.error.endpointslices = new ApiError(403, "Forbidden", { error: "forbidden", message: "endpointslices is forbidden" });
    renderTab({ resourceData: service() });
    expect(screen.getByText("Your user isn't allowed to list EndpointSlices in shop, so the endpoints can't be shown.")).toBeInTheDocument();
  });

  it("has no endpoints card for an ExternalName Service", () => {
    renderTab({ resourceData: service({ type: "ExternalName", externalName: "db.example.com" }) });
    expect(screen.queryByRole("region", { name: "Endpoints" })).toBeNull();
  });
});

const policy = (name: string, podSelector: unknown, policyTypes: string[]): Row => ({
  obj: { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name, namespace: "shop", uid: name }, spec: { podSelector, policyTypes } },
});

// A NetworkPolicy showed its selector and rules, not the pods it isolates, and a
// pod's page didn't list the policies that drop most of its traffic.
describe("a NetworkPolicy's Overview", () => {
  it("lists the pods its podSelector picks", () => {
    renderTab({ kind: "networkpolicy", name: "web-from-crashy", resourceData: policy("web-from-crashy", { matchLabels: { app: "web" } }, ["Ingress"]).obj });
    expect(JSON.parse(screen.getByTestId("pods-card").textContent ?? "")).toEqual({ selector: { matchLabels: { app: "web" } } });
  });

  // The policy card and the Pods card both said that it selects every pod.
  it("lists every pod in its namespace for an empty podSelector, and says so once", () => {
    renderTab({ kind: "networkpolicy", name: "deny-all", resourceData: policy("deny-all", {}, ["Ingress", "Egress"]).obj });
    expect(JSON.parse(screen.getByTestId("pods-card").textContent ?? "")).toEqual({ every: true });
    expect(screen.getAllByText(/every pod/)).toHaveLength(1);
  });
});

describe("a pod's Overview", () => {
  const pod = { apiVersion: "v1", kind: "Pod", metadata: { name: "web-1", namespace: "shop", uid: "p1", labels: { app: "web" } }, spec: { containers: [{ name: "app" }] }, status: { phase: "Running" } };

  it("lists the NetworkPolicies that select it, with the traffic each isolates", () => {
    objects.rows.networkpolicies = [
      policy("web-from-crashy", { matchLabels: { app: "web" } }, ["Ingress", "Egress"]),
      policy("api-only", { matchLabels: { app: "api" } }, ["Ingress"]),
      policy("deny-all", {}, ["Egress"]),
    ];
    renderTab({ kind: "pod", name: "web-1", resourceData: pod });
    expect(objects.asked).toContainEqual({ resource: "networkpolicies", namespace: "shop" });
    const card = screen.getByRole("region", { name: "Network policies" });
    const items = within(card).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByRole("link", { name: "deny-all" })).toHaveAttribute("href", "/resources/networkpolicies/shop/deny-all");
    expect(items[0]).toHaveTextContent("Egress");
    expect(within(items[1]!).getByRole("link", { name: "web-from-crashy" })).toBeInTheDocument();
    expect(items[1]).toHaveTextContent("Ingress and egress");
    expect(within(card).queryByText("api-only")).toBeNull();
  });

  it("gives its policies' links a target 24 px tall", () => {
    objects.rows.networkpolicies = [policy("deny-all", {}, ["Egress"]), policy("web-from-crashy", { matchLabels: { app: "web" } }, ["Ingress"])];
    renderTab({ kind: "pod", name: "web-1", resourceData: pod });
    const links = within(screen.getByRole("region", { name: "Network policies" })).getAllByRole("link");
    expect(links).toHaveLength(2);
    for (const link of links) expect(link).toHaveClass("inline-flex", "min-h-6", "items-center");
  });

  // It said "so none limits its traffic", which AdminNetworkPolicy, Cilium's and Calico's policies may.
  it("says when none selects it, and no more than that", () => {
    objects.rows.networkpolicies = [policy("api-only", { matchLabels: { app: "api" } }, ["Ingress"])];
    renderTab({ kind: "pod", name: "web-1", resourceData: pod });
    expect(screen.getByText("No NetworkPolicy selects this pod. Policies of other kinds, such as AdminNetworkPolicy and Cilium's or Calico's own, may still limit its traffic.")).toBeInTheDocument();
  });

  // It said they don't apply: Kubernetes leaves it to the network plugin, and some apply them.
  it("says NetworkPolicies may not apply to a pod on its node's network, and lists those that select it", () => {
    objects.rows.networkpolicies = [policy("deny-all", {}, ["Ingress", "Egress"])];
    renderTab({ kind: "pod", name: "web-1", resourceData: { ...pod, spec: { ...pod.spec, hostNetwork: true } } });
    const card = screen.getByRole("region", { name: "Network policies" });
    expect(card).toHaveTextContent("NetworkPolicies may not apply to a pod on its node's network; most network plugins ignore them for such pods.");
    expect(within(card).getByRole("link", { name: "deny-all" })).toBeInTheDocument();
    expect(objects.asked).toContainEqual({ resource: "networkpolicies", namespace: "shop" });
  });

  it("says when the user may not list NetworkPolicies", () => {
    objects.error.networkpolicies = new ApiError(403, "Forbidden", { error: "forbidden", message: "networkpolicies is forbidden" });
    renderTab({ kind: "pod", name: "web-1", resourceData: pod });
    expect(screen.getByText("Your user isn't allowed to list NetworkPolicies in shop, so the ones that select this pod can't be shown.")).toBeInTheDocument();
  });
});
