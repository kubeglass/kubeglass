// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as rtlRender, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { objectHref } from "@/kinds/paths";
import { buildRegistry, currentRegistry, setCurrentRegistry } from "@/kinds/registry";
import type { KubeObject } from "@/kinds/types";
import { getDemoResponse } from "@/lib/demo-data";
import type { APIGroupInfo } from "@/types/kubernetes";

import { EventOverview } from "../EventOverview";
import { IngressClassOverview } from "../IngressClassOverview";

// The object link's hover card asks react-query.
const render = (ui: ReactNode) => rtlRender(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const row = (label: string) => screen.getByText(label).closest("div")!;

// An Event's page had only its Metadata card: none of what the event says.
describe("EventOverview", () => {
  it("says what happened, to which object, how often and who reported it", () => {
    const event = {
      apiVersion: "v1", kind: "Event",
      metadata: { name: "web-1.17f3", namespace: "shop" },
      type: "Warning", reason: "BackOff", message: "Back-off restarting failed container app in pod web-1",
      count: 14, firstTimestamp: ago(90), lastTimestamp: ago(2),
      involvedObject: { apiVersion: "v1", kind: "Pod", name: "web-1", namespace: "shop", fieldPath: "spec.containers{app}" },
      source: { component: "kubelet", host: "node-1" },
    } as unknown as KubeObject;
    render(<MemoryRouter><EventOverview data={event} /></MemoryRouter>);
    expect(row("Type")).toHaveTextContent("Warning");
    expect(row("Reason")).toHaveTextContent("BackOff");
    expect(screen.getByText("Back-off restarting failed container app in pod web-1")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Pod/web-1" })).toHaveAttribute("href", "/resources/pods/shop/web-1");
    expect(row("Object")).toHaveTextContent("spec.containers{app}");
    expect(row("Count")).toHaveTextContent("14");
    expect(row("First seen")).toHaveTextContent("1h30m ago");
    expect(row("Last seen")).toHaveTextContent("2m ago");
    expect(row("Reported by")).toHaveTextContent("kubelet on node-1");
  });

  // The list's Object link does the same: Kubernetes writes an event in its object's namespace.
  it("links an object that names no namespace in the event's namespace, unless its kind has none", () => {
    const event = (involvedObject: object) => ({
      apiVersion: "v1", kind: "Event", metadata: { name: "e.17f3", namespace: "shop" }, type: "Normal", reason: "Pulled", involvedObject,
    }) as unknown as KubeObject;
    const { unmount } = render(<MemoryRouter><EventOverview data={event({ apiVersion: "v1", kind: "Pod", name: "web-1" })} /></MemoryRouter>);
    expect(screen.getByRole("link", { name: "Pod/web-1" })).toHaveAttribute("href", "/resources/pods/shop/web-1");
    unmount();
    render(<MemoryRouter><EventOverview data={event({ apiVersion: "v1", kind: "Node", name: "node-1" })} /></MemoryRouter>);
    expect(screen.getByRole("link", { name: "Node/node-1" })).toHaveAttribute("href", "/resources/nodes/node-1");
  });

  // Written the new way through core/v1: a series, eventTime and reportingComponent, no count or timestamps.
  it("reads an event written with a series and eventTime", () => {
    const event = {
      apiVersion: "v1", kind: "Event",
      metadata: { name: "x", namespace: "shop" },
      type: "Normal", reason: "ScalingReplicaSet", message: "Scaled up replica set web-5c6b to 3", action: "Scaling",
      involvedObject: { apiVersion: "apps/v1", kind: "Deployment", name: "web", namespace: "shop" },
      firstTimestamp: null, lastTimestamp: null, source: {},
      reportingComponent: "deployment-controller", eventTime: ago(5), series: { count: 3, lastObservedTime: ago(1) },
    } as unknown as KubeObject;
    render(<MemoryRouter><EventOverview data={event} /></MemoryRouter>);
    expect(screen.getByText("Scaled up replica set web-5c6b to 3")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Deployment/web" })).toHaveAttribute("href", "/resources/deployments/shop/web");
    expect(row("Count")).toHaveTextContent("3");
    expect(row("Action")).toHaveTextContent("Scaling");
    expect(row("Reported by")).toHaveTextContent("deployment-controller");
    expect(row("Last seen")).toHaveTextContent("1m ago");
  });

  describe("with the kinds discovery found", () => {
    const before = currentRegistry();
    afterEach(() => setCurrentRegistry(before));

    // The endpoint controller's event, as a cluster sends it: Endpoints is a kind discovery names.
    it("links an Endpoints object's event to its Endpoints page", () => {
      setCurrentRegistry(buildRegistry([{ name: "", preferredVersion: "v1", versions: ["v1"], resources: [
        { group: "", version: "v1", name: "endpoints", kind: "Endpoints", namespaced: true, verbs: ["get", "list", "watch"] },
      ] }]));
      const event = {
        apiVersion: "v1", kind: "Event", metadata: { name: "notification-svc.18db2f01", namespace: "production" },
        type: "Normal", reason: "NoPods", message: "No matching pods found",
        involvedObject: { apiVersion: "v1", kind: "Endpoints", name: "notification-svc", namespace: "production" },
      } as unknown as KubeObject;
      render(<MemoryRouter><EventOverview data={event} /></MemoryRouter>);
      expect(screen.getByRole("link", { name: "Endpoints/notification-svc" })).toHaveAttribute("href", "/resources/endpoints/production/notification-svc");
    });

    // An Endpoint and a production-app Application the demo didn't have showed as plain text.
    it("links every demo event's object", () => {
      const registry = buildRegistry(getDemoResponse<{ data: APIGroupInfo[] }>("/api/v1/resources/groups").data);
      setCurrentRegistry(registry);
      const events = getDemoResponse<{ data: (KubeObject & { involvedObject: { apiVersion: string; kind: string; name: string; namespace?: string } })[] }>("/api/v1/objects/_core/v1/events").data;
      for (const event of events) {
        const o = event.involvedObject;
        const { unmount } = render(<MemoryRouter><EventOverview data={event} /></MemoryRouter>);
        expect(screen.getByRole("link", { name: `${o.kind}/${o.name}` })).toHaveAttribute("href", objectHref(registry.forObject(o.apiVersion, o.kind)!, o.namespace, o.name));
        unmount();
      }
    });
  });
});

// An IngressClass's page had only its Metadata card.
describe("IngressClassOverview", () => {
  it("names its controller, its parameters and whether it is the default class", () => {
    const cls = {
      apiVersion: "networking.k8s.io/v1", kind: "IngressClass",
      metadata: { name: "nginx", annotations: { "ingressclass.kubernetes.io/is-default-class": "true" } },
      spec: { controller: "k8s.io/ingress-nginx", parameters: { apiGroup: "k8s.example.com", kind: "IngressParameters", name: "external-lb", scope: "Namespace", namespace: "ingress" } },
    } as unknown as KubeObject;
    render(<MemoryRouter><IngressClassOverview data={cls} /></MemoryRouter>);
    expect(row("Controller")).toHaveTextContent("k8s.io/ingress-nginx");
    expect(row("Parameters")).toHaveTextContent("IngressParameters/external-lb");
    expect(row("Parameters")).toHaveTextContent("in ingress");
    expect(row("Default class")).toHaveTextContent("Yes");
  });

  // Kong's IngressClassParameters is listed as ingressclassparameterses:
  // "IngressClassParameters.configuration.konghq.com" resolved to no kind.
  describe("with a parameters kind whose plural isn't its lower-cased kind", () => {
    const before = currentRegistry();
    afterEach(() => setCurrentRegistry(before));

    it("links the parameters object by its group and kind", () => {
      setCurrentRegistry(buildRegistry([
        { name: "", preferredVersion: "v1", versions: ["v1"], resources: [{ group: "", version: "v1", name: "pods", kind: "Pod", namespaced: true, shortNames: [], verbs: ["get", "list"] }] },
        { name: "configuration.konghq.com", preferredVersion: "v1", versions: ["v1"], resources: [{ group: "configuration.konghq.com", version: "v1", name: "ingressclassparameterses", kind: "IngressClassParameters", namespaced: true, shortNames: [], verbs: ["get", "list"] }] },
      ]));
      const cls = {
        apiVersion: "networking.k8s.io/v1", kind: "IngressClass", metadata: { name: "kong" },
        spec: { controller: "ingress-controllers.konghq.com/kong", parameters: { apiGroup: "configuration.konghq.com", kind: "IngressClassParameters", name: "kong-params", scope: "Namespace", namespace: "kong" } },
      } as unknown as KubeObject;
      render(<MemoryRouter><IngressClassOverview data={cls} /></MemoryRouter>);
      expect(screen.getByRole("link", { name: "IngressClassParameters/kong-params" })).toHaveAttribute("href", "/resources/ingressclassparameterses.configuration.konghq.com/kong/kong-params");
    });
  });

  it("says when it isn't the default and has no parameters", () => {
    const cls = { apiVersion: "networking.k8s.io/v1", kind: "IngressClass", metadata: { name: "traefik" }, spec: { controller: "traefik.io/ingress-controller" } } as unknown as KubeObject;
    render(<MemoryRouter><IngressClassOverview data={cls} /></MemoryRouter>);
    expect(row("Default class")).toHaveTextContent("No");
    expect(row("Parameters")).toHaveTextContent("None");
  });
});
