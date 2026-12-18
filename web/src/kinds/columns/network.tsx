// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Box, Copy } from "lucide-react";
import { type ReactNode, useMemo } from "react";

import { copyText } from "@/components/resource-list/copyText";
import { t } from "@/i18n";
import { listHref } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { useObjects } from "@/kinds/useObjects";
import { cn } from "@/lib/utils";

import type { EndpointCount, KindAction, KindExtras } from "../types";
import { col, type Column, get, type KubeObject, Mono, Muted, ObjectLink, Ratio, type Row, str, useListData } from "./helpers";

const h = (key: string) => () => t(`resourceList.col.${key}`);

const list = <T,>(obj: unknown, path: string): T[] => {
  const v = get(obj, path);
  return Array.isArray(v) ? (v as T[]) : [];
};

const labelMap = (obj: unknown, path: string): Record<string, string> => {
  const v = get(obj, path);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
};

/** "app=web,tier=api": a label map as a selector, which the list filter also reads. */
export function labelsText(labels: Record<string, string>, sep = ", "): string {
  return Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(sep);
}

const unique = (xs: string[]) => [...new Set(xs.filter(Boolean))];

/** One line of a cell. Its children are flex items, so truncate works on them. */
export function Line({ children }: { children: ReactNode }) {
  return <span className="flex min-w-0 items-baseline gap-1">{children}</span>;
}

/**
 * How many items fit in about `chars` characters joined with ", ", so a cell
 * shows whole values and "+N" rather than cutting the second one off. At
 * least one.
 */
export function fitting(items: string[], chars: number): number {
  let len = 0;
  for (let i = 0; i < items.length; i++) {
    len += items[i]!.length + (i ? 2 : 0);
    if (len > chars) return Math.max(1, i);
  }
  return items.length;
}

/**
 * The items that fit in `chars`, then "+N" with all of them in its tooltip.
 * The "+N" sits above the row's link so the tooltip shows; the rest of the
 * cell still opens the row.
 */
function Some({ items, chars = 0, details, className }: { items: string[]; chars?: number; details?: string[]; className?: string }) {
  if (items.length === 0) return <Muted />;
  const shown = fitting(items, chars);
  return (
    <Line>
      <span className={cn("truncate font-mono text-xs", className)}>{items.slice(0, shown).join(", ")}</span>
      <More items={details ?? items} shown={shown} />
    </Line>
  );
}

/** "+N" for what didn't fit, with the full list in its tooltip. */
function More({ items, shown = 1 }: { items: string[]; shown?: number }) {
  const rest = items.length - shown;
  if (rest <= 0) return null;
  return <span className="kg-list-above shrink-0 cursor-default text-xs text-content-tertiary" title={items.join("\n")}>+{rest}</span>;
}

// Services

interface ServicePort {
  name?: string;
  port?: number;
  protocol?: string;
  targetPort?: number | string;
  nodePort?: number;
}

/** A Service port as kubectl prints it: "80/TCP", or "80:30080/TCP" with a node port. */
export function formatServicePort(p: ServicePort): string {
  const proto = p.protocol || "TCP";
  return p.nodePort ? `${p.port ?? "?"}:${p.nodePort}/${proto}` : `${p.port ?? "?"}/${proto}`;
}

/** One line of the ports tooltip: "http: 80/TCP → 8080, node port 30080". */
function portDetail(p: ServicePort): string {
  const name = p.name ? `${p.name}: ` : "";
  const target = p.targetPort !== undefined && String(p.targetPort) !== String(p.port) ? ` → ${p.targetPort}` : "";
  const node = p.nodePort ? `, ${t("resourceList.net.nodePort", { port: p.nodePort })}` : "";
  return `${name}${p.port ?? "?"}/${p.protocol || "TCP"}${target}${node}`;
}

export const servicePorts = (obj: unknown): string[] => list<ServicePort>(obj, "spec.ports").map(formatServicePort);

/** Sorts by the first port's number. */
const portsSort = (obj: unknown): number | undefined => list<ServicePort>(obj, "spec.ports")[0]?.port;

/** Where the Service is reached from outside: load balancer addresses, external IPs or the ExternalName. */
export function externalAddresses(obj: unknown): string[] {
  if (str(obj, "spec.type") === "ExternalName") return unique([str(obj, "spec.externalName")]);
  const lb = list<{ ip?: string; hostname?: string }>(obj, "status.loadBalancer.ingress").map((i) => i.ip || i.hostname || "");
  return unique([...lb, ...list<string>(obj, "spec.externalIPs")]);
}

export function clusterIPs(obj: unknown): string[] {
  const ips = list<string>(obj, "spec.clusterIPs");
  return ips.length ? ips : unique([str(obj, "spec.clusterIP")]);
}

const isHeadless = (obj: unknown) => str(obj, "spec.clusterIP") === "None";

/**
 * Ready and total endpoints per Service, keyed "namespace/name". A dual-stack
 * Service has a slice per address family with the same pods in each, so the
 * family with the most endpoints counts, not the sum.
 */
export function endpointCounts(slices: KubeObject[]): Map<string, EndpointCount> {
  const byFamily = new Map<string, Map<string, EndpointCount>>();
  for (const s of slices) {
    const svc = s.metadata.labels?.["kubernetes.io/service-name"];
    if (!svc) continue;
    const key = `${s.metadata.namespace ?? ""}/${svc}`;
    const family = str(s, "addressType") || "IPv4";
    const c = sliceEndpoints(s);
    const families = byFamily.get(key) ?? new Map<string, EndpointCount>();
    const cur = families.get(family) ?? { ready: 0, total: 0 };
    families.set(family, { ready: cur.ready + c.ready, total: cur.total + c.total });
    byFamily.set(key, families);
  }
  const out = new Map<string, EndpointCount>();
  for (const [key, families] of byFamily) {
    let best: EndpointCount = { ready: 0, total: 0 };
    for (const c of families.values()) if (c.total > best.total || (c.total === best.total && c.ready > best.ready)) best = c;
    out.set(key, best);
  }
  return out;
}

/**
 * Endpoint counts for the Services list: one EndpointSlice list for the
 * namespace, shared with the EndpointSlices page and kept live by its watch.
 */
export function useServiceEndpoints(namespace: string, enabled: boolean): Map<string, EndpointCount> | undefined {
  const kind = enabled ? currentRegistry().resolve("endpointslices") : undefined;
  const { data } = useObjects(kind, { namespace });
  const rows = data?.rows;
  return useMemo(() => (rows ? endpointCounts(rows.map((r) => r.obj)) : undefined), [rows]);
}

const serviceKey = (row: Row) => `${row.obj.metadata.namespace ?? ""}/${row.obj.metadata.name}`;
const hasSelector = (obj: unknown) => Object.keys(labelMap(obj, "spec.selector")).length > 0;

function ServiceEndpoints({ row }: { row: Row }) {
  const counts = useListData().serviceEndpoints;
  if (!counts || str(row.obj, "spec.type") === "ExternalName") return <Muted />;
  const c = counts.get(serviceKey(row));
  // No endpoints behind a selector: no pod matches it. Without a selector
  // endpoints are managed by hand, and none may be intended.
  if (!c?.total) return hasSelector(row.obj) ? <span className="tabular-nums text-status-warning">0</span> : <Muted />;
  return <Ratio ready={c.ready} total={c.total} />;
}

const services: Column[] = [
  col({ id: "type", priority: 3, header: h("type"), width: "6.75rem", sort: (r) => str(r.obj, "spec.type") || "ClusterIP", cell: (r) => <span className="block truncate text-content-secondary">{str(r.obj, "spec.type") || /* i18n-ignore */ "ClusterIP"}</span> }),
  col({
    id: "clusterIP", priority: 4, header: h("clusterIP"), width: "7.5rem",
    sort: (r) => (isHeadless(r.obj) ? "" : clusterIPs(r.obj)[0]),
    text: (r) => (isHeadless(r.obj) ? t("resourceList.net.headless") : clusterIPs(r.obj).join(" ")),
    cell: (r) => (isHeadless(r.obj) ? <span className="block truncate text-content-tertiary">{t("resourceList.net.headless")}</span> : <Some items={clusterIPs(r.obj)} />),
  }),
  col({
    id: "externalIP", priority: 4, header: h("externalIP"), width: "minmax(7rem, 0.9fr)",
    sort: (r) => externalAddresses(r.obj)[0],
    text: (r) => externalAddresses(r.obj).join(" "),
    cell: (r) => <Some items={externalAddresses(r.obj)} />,
  }),
  col({
    id: "ports", priority: 2, header: h("ports"), width: "minmax(8.5rem, 1.1fr)",
    sort: (r) => portsSort(r.obj),
    text: (r) => servicePorts(r.obj).join(" "),
    cell: (r) => <Some items={servicePorts(r.obj)} chars={15} details={list<ServicePort>(r.obj, "spec.ports").map(portDetail)} />,
  }),
  col({
    id: "endpoints", priority: 3, header: h("endpoints"), width: "5.5rem",
    sort: (r, d) => d.serviceEndpoints?.get(serviceKey(r))?.ready,
    text: (r, d) => {
      const c = d.serviceEndpoints?.get(serviceKey(r));
      return c ? `${c.ready}/${c.total}` : "";
    },
    cell: (r) => <ServiceEndpoints row={r} />,
  }),
  col({
    id: "selector", header: h("selector"), width: "minmax(8rem, 1.2fr)", wide: true,
    text: (r) => labelsText(labelMap(r.obj, "spec.selector")),
    cell: (r) => {
      const sel = labelsText(labelMap(r.obj, "spec.selector"));
      return sel ? <Mono className="block text-content-secondary">{sel}</Mono> : <Muted />;
    },
  }),
];

const serviceActions: KindAction[] = [
  {
    id: "showPods", label: () => t("resourceList.net.showPods"), icon: Box,
    when: (r) => hasSelector(r.obj),
    run: ([r], { navigate }) => {
      if (r) navigate(listHref("pods", { ns: r.obj.metadata.namespace, q: labelsText(labelMap(r.obj, "spec.selector"), ",") }));
    },
  },
  {
    id: "copyDns", label: () => t("resourceList.net.copyDns"), icon: Copy, anyCluster: true,
    when: (r) => str(r.obj, "spec.type") !== "ExternalName",
    run: ([r]) => {
      if (r) copyText(`${r.obj.metadata.name}.${r.obj.metadata.namespace}.svc`);
    },
  },
];

// Ingresses

interface IngressBackend {
  service?: { name?: string; port?: { number?: number; name?: string } };
  resource?: { kind?: string; name?: string };
}
interface IngressPath {
  path?: string;
  backend?: IngressBackend;
}
interface IngressRule {
  host?: string;
  http?: { paths?: IngressPath[] };
}

/** The class from spec.ingressClassName, or the older annotation. */
export function ingressClass(obj: KubeObject): { name: string; fromAnnotation: boolean } {
  const name = str(obj, "spec.ingressClassName");
  if (name) return { name, fromAnnotation: false };
  return { name: obj.metadata.annotations?.["kubernetes.io/ingress.class"] ?? "", fromAnnotation: true };
}

export const ingressHosts = (obj: unknown): string[] => unique(list<IngressRule>(obj, "spec.rules").map((r) => r.host ?? ""));

/** The hosts a TLS entry covers, so links to them can use https. */
const tlsHosts = (obj: unknown) => new Set(list<{ hosts?: string[] }>(obj, "spec.tls").flatMap((e) => e.hosts ?? []));

interface IngressRoute {
  host: string;
  /** Empty for the default backend. */
  path: string;
  backend: string;
  /** The Service it goes to, when the backend is one. */
  service?: string;
}

export function backendText(b: IngressBackend | undefined): string {
  if (b?.service) {
    const port = b.service.port?.number ?? b.service.port?.name;
    return port !== undefined ? `${b.service.name}:${port}` : (b.service.name ?? "");
  }
  if (b?.resource) return `${b.resource.kind}/${b.resource.name}`;
  return "";
}

/** Every path with where it goes, then the default backend. */
export function ingressRoutes(obj: unknown): IngressRoute[] {
  const out: IngressRoute[] = [];
  for (const rule of list<IngressRule>(obj, "spec.rules")) {
    for (const p of rule.http?.paths ?? []) {
      out.push({ host: rule.host ?? "", path: p.path || "/", backend: backendText(p.backend), service: p.backend?.service?.name });
    }
  }
  const def = get(obj, "spec.defaultBackend") as IngressBackend | undefined;
  if (def) out.push({ host: "", path: "", backend: backendText(def), service: def.service?.name });
  return out;
}

const routePath = (r: IngressRoute) => r.path || t("resourceList.net.defaultBackend");
const routeText = (r: IngressRoute) => `${r.host}${routePath(r)} → ${r.backend}`;

function IngressHosts({ obj }: { obj: KubeObject }) {
  const hosts = ingressHosts(obj);
  if (hosts.length === 0) return <Muted>*</Muted>;
  const first = hosts[0]!;
  const tls = tlsHosts(obj);
  const url = `${tls.has(first) ? "https" : "http"}://${first}`;
  return (
    <Line>
      {first.includes("*") ? (
        <Mono>{first}</Mono>
      ) : (
        <a href={url} target="_blank" rel="noopener noreferrer" title={url} className="kg-list-above truncate font-mono text-xs text-content-link hover:underline">
          {first}
        </a>
      )}
      <More items={hosts} />
    </Line>
  );
}

function IngressPaths({ obj }: { obj: KubeObject }) {
  const routes = ingressRoutes(obj);
  const first = routes[0];
  if (!first) return <Muted />;
  const ns = obj.metadata.namespace;
  return (
    <Line>
      <span className="shrink-0 font-mono text-xs text-content-secondary">{routePath(first)} →</span>
      {first.service ? (
        <ObjectLink kind="Service" apiVersion="v1" namespace={ns} name={first.service}>{first.backend}</ObjectLink>
      ) : (
        <Mono>{first.backend || "–"}</Mono>
      )}
      <More items={routes.map(routeText)} />
    </Line>
  );
}

function IngressTLS({ obj }: { obj: KubeObject }) {
  const entries = list<{ secretName?: string; hosts?: string[] }>(obj, "spec.tls");
  if (entries.length === 0) return <Muted />;
  const secrets = unique(entries.map((e) => e.secretName ?? ""));
  // TLS without a secret uses the controller's default certificate.
  if (secrets.length === 0) return <span className="text-content-secondary">{t("resourceList.yes")}</span>;
  return (
    <Line>
      <ObjectLink kind="Secret" apiVersion="v1" namespace={obj.metadata.namespace} name={secrets[0]!} />
      <More items={secrets} />
    </Line>
  );
}

const loadBalancerAddresses = (obj: unknown): string[] =>
  unique(list<{ ip?: string; hostname?: string }>(obj, "status.loadBalancer.ingress").map((i) => i.ip || i.hostname || ""));

const ingresses: Column[] = [
  col({
    id: "class", priority: 4, header: h("class"), width: "minmax(6rem, 0.7fr)",
    sort: (r) => ingressClass(r.obj).name,
    cell: (r) => {
      const c = ingressClass(r.obj);
      if (!c.name) return <Muted />;
      return <Line>{c.fromAnnotation ? <Mono className="text-content-secondary">{c.name}</Mono> : <ObjectLink kind="IngressClass" apiVersion="networking.k8s.io/v1" name={c.name} />}</Line>;
    },
  }),
  col({
    id: "hosts", priority: 2, header: h("hosts"), width: "minmax(9rem, 1.3fr)",
    sort: (r) => ingressHosts(r.obj)[0],
    text: (r) => ingressHosts(r.obj).join(" "),
    cell: (r) => <IngressHosts obj={r.obj} />,
  }),
  col({
    id: "paths", priority: 3, header: h("paths"), width: "minmax(10rem, 1.5fr)",
    sort: (r) => ingressRoutes(r.obj)[0]?.path,
    text: (r) => ingressRoutes(r.obj).map(routeText).join(" "),
    cell: (r) => <IngressPaths obj={r.obj} />,
  }),
  col({
    id: "tls", priority: 4, header: h("tls"), width: "minmax(6rem, 0.8fr)",
    sort: (r) => list(r.obj, "spec.tls").length,
    text: (r) => list<{ secretName?: string }>(r.obj, "spec.tls").map((e) => e.secretName ?? "").join(" "),
    cell: (r) => <IngressTLS obj={r.obj} />,
  }),
  col({
    id: "address", priority: 4, header: h("address"), width: "minmax(7rem, 0.8fr)",
    sort: (r) => loadBalancerAddresses(r.obj)[0],
    text: (r) => loadBalancerAddresses(r.obj).join(" "),
    cell: (r) => <Some items={loadBalancerAddresses(r.obj)} />,
  }),
];

// Ingress classes

/** Yes, or a quiet No. */
export const yesNo = (v: boolean) => (v ? <span className="text-content">{t("resourceList.yes")}</span> : <span className="text-content-tertiary">{t("resourceList.no")}</span>);

const isDefaultIngressClass = (obj: KubeObject) => obj.metadata.annotations?.["ingressclass.kubernetes.io/is-default-class"] === "true";

/** "IngressParameters/external-lb", what spec.parameters points at. */
export function parametersRef(obj: unknown): string {
  const kind = str(obj, "spec.parameters.kind");
  const name = str(obj, "spec.parameters.name");
  return kind || name ? `${kind}/${name}` : "";
}

const ingressClasses: Column[] = [
  col({ id: "controller", priority: 2, header: h("controller"), width: "minmax(10rem, 1.5fr)", sort: (r) => str(r.obj, "spec.controller"), cell: (r) => <Mono className="block text-content-secondary">{str(r.obj, "spec.controller") || "–"}</Mono> }),
  col({
    id: "default", priority: 3, header: h("default"), width: "5rem",
    sort: (r) => (isDefaultIngressClass(r.obj) ? 0 : 1),
    text: (r) => (isDefaultIngressClass(r.obj) ? t("resourceList.col.default") : ""),
    cell: (r) => yesNo(isDefaultIngressClass(r.obj)),
  }),
  col({ id: "parameters", header: h("parameters"), width: "minmax(8rem, 1fr)", sort: (r) => parametersRef(r.obj), cell: (r) => (parametersRef(r.obj) ? <Mono className="block text-content-secondary">{parametersRef(r.obj)}</Mono> : <Muted />) }),
];

// Network policies

type Direction = "Ingress" | "Egress";

/** The directions a policy restricts. Without policyTypes, Ingress always and Egress when it has egress rules. */
export function policyTypes(obj: unknown): Direction[] {
  const types = list<Direction>(obj, "spec.policyTypes");
  if (types.length) return types;
  return list(obj, "spec.egress").length ? ["Ingress", "Egress"] : ["Ingress"];
}

type RuleSummary = { kind: "open" } | { kind: "denyAll" } | { kind: "allowAll" } | { kind: "rules"; count: number };

/**
 * What a policy does in one direction: leaves it open, denies everything (the
 * direction is restricted and has no rules), allows everything (a rule with
 * no peers and no ports), or allows what its rules list.
 */
export function ruleSummary(obj: unknown, dir: Direction): RuleSummary {
  if (!policyTypes(obj).includes(dir)) return { kind: "open" };
  const rules = list<{ from?: unknown[]; to?: unknown[]; ports?: unknown[] }>(obj, dir === "Ingress" ? "spec.ingress" : "spec.egress");
  if (rules.length === 0) return { kind: "denyAll" };
  const peers = (r: (typeof rules)[number]) => (dir === "Ingress" ? r.from : r.to);
  if (rules.some((r) => !peers(r)?.length && !r.ports?.length)) return { kind: "allowAll" };
  return { kind: "rules", count: rules.length };
}

export function ruleText(s: RuleSummary): string {
  switch (s.kind) {
    case "open": return "";
    case "denyAll": return t("resourceList.net.denyAll");
    case "allowAll": return t("resourceList.net.allowAll");
    case "rules": return t("resourceList.net.rules", { count: s.count });
  }
}

/** Most open first when sorted ascending: not restricted, allow all, rules, deny all. */
export function ruleSort(s: RuleSummary): number {
  switch (s.kind) {
    case "open": return -1;
    case "allowAll": return 0;
    case "rules": return s.count;
    case "denyAll": return 1e6;
  }
}

function rulesColumn(dir: Direction): Column {
  return col({
    id: dir === "Ingress" ? "ingress" : "egress", header: h(dir === "Ingress" ? "ingress" : "egress"), width: "6rem", priority: 3, wrap: true,
    sort: (r) => ruleSort(ruleSummary(r.obj, dir)),
    text: (r) => ruleText(ruleSummary(r.obj, dir)),
    cell: (r) => {
      const s = ruleSummary(r.obj, dir);
      return s.kind === "open" ? <Muted /> : <span className="block hyphens-auto break-words text-content-secondary">{ruleText(s)}</span>;
    },
  });
}

interface Requirement {
  key?: string;
  operator?: string;
  values?: string[];
}

/** A label selector in kubectl's syntax: "app=web, tier in (api,db), !canary". */
export function selectorText(sel: unknown): string {
  const labels = Object.entries(labelMap(sel, "matchLabels")).map(([k, v]) => `${k}=${v}`);
  const exprs = list<Requirement>(sel, "matchExpressions").map((e) => {
    const values = `(${(e.values ?? []).join(",")})`;
    switch (e.operator) {
      case "In": return `${e.key} in ${values}`;
      case "NotIn": return `${e.key} notin ${values}`;
      case "Exists": return e.key ?? "";
      case "DoesNotExist": return `!${e.key}`;
      default: return `${e.key} ${e.operator ?? ""} ${values}`.trim();
    }
  });
  return [...labels, ...exprs].join(", ");
}

const podSelectorText = (obj: unknown) => selectorText(get(obj, "spec.podSelector"));

const networkPolicies: Column[] = [
  col({
    id: "podSelector", priority: 2, header: h("podSelector"), width: "minmax(10rem, 1.5fr)",
    sort: (r) => podSelectorText(r.obj),
    text: (r) => podSelectorText(r.obj) || t("resourceList.net.allPods"),
    cell: (r) => {
      const sel = podSelectorText(r.obj);
      return sel ? <Mono className="block text-content-secondary">{sel}</Mono> : <span className="block truncate text-content-secondary">{t("resourceList.net.allPods")}</span>;
    },
  }),
  rulesColumn("Ingress"),
  rulesColumn("Egress"),
  col({ id: "policyTypes", header: h("policyTypes"), width: "8rem", wide: true, sort: (r) => policyTypes(r.obj).join(", "), cell: (r) => <span className="block truncate text-content-secondary">{policyTypes(r.obj).join(", ")}</span> }),
];

const networkPolicyActions: KindAction[] = [
  {
    id: "showPods", label: () => t("resourceList.net.showPods"), icon: Box,
    // The list filter reads label equality, not set expressions.
    when: (r) => list(r.obj, "spec.podSelector.matchExpressions").length === 0,
    run: ([r], { navigate }) => {
      if (r) navigate(listHref("pods", { ns: r.obj.metadata.namespace, q: labelsText(labelMap(r.obj, "spec.podSelector.matchLabels"), ",") || undefined }));
    },
  },
];

// Endpoint slices

interface SliceEndpoint {
  addresses?: string[];
  conditions?: { ready?: boolean };
}
interface SlicePort {
  name?: string;
  port?: number;
  protocol?: string;
}

/** Endpoints in a slice and how many are ready; an unknown readiness counts as ready, as the API says. */
export function sliceEndpoints(obj: unknown): EndpointCount {
  const eps = list<SliceEndpoint>(obj, "endpoints");
  return { ready: eps.filter((e) => e.conditions?.ready !== false).length, total: eps.length };
}

export const slicePorts = (obj: unknown): string[] => list<SlicePort>(obj, "ports").map((p) => `${p.port ?? "?"}/${p.protocol || "TCP"}`);
const slicePortDetails = (obj: unknown): string[] => list<SlicePort>(obj, "ports").map((p) => `${p.name ? `${p.name}: ` : ""}${p.port ?? "?"}/${p.protocol || "TCP"}`);
export const sliceAddresses = (obj: unknown): string[] => list<SliceEndpoint>(obj, "endpoints").flatMap((e) => e.addresses ?? []);

const sliceService = (obj: KubeObject) => obj.metadata.labels?.["kubernetes.io/service-name"] ?? "";

const endpointSlices: Column[] = [
  col({
    id: "service", priority: 2, header: h("service"), width: "minmax(8rem, 1.2fr)",
    sort: (r) => sliceService(r.obj),
    cell: (r) => (sliceService(r.obj) ? <Line><ObjectLink kind="Service" apiVersion="v1" namespace={r.obj.metadata.namespace} name={sliceService(r.obj)} /></Line> : <Muted />),
  }),
  col({ id: "addressType", priority: 4, header: h("addressType"), width: "6.5rem", sort: (r) => str(r.obj, "addressType"), cell: (r) => <span className="block truncate text-content-secondary">{str(r.obj, "addressType") || "–"}</span> }),
  col({
    id: "endpoints", priority: 3, header: h("endpoints"), width: "5.5rem",
    sort: (r) => sliceEndpoints(r.obj).ready,
    text: (r) => {
      const c = sliceEndpoints(r.obj);
      return `${c.ready}/${c.total}`;
    },
    cell: (r) => {
      const c = sliceEndpoints(r.obj);
      return c.total === 0 ? <span className="tabular-nums text-content-tertiary">0</span> : <Ratio ready={c.ready} total={c.total} />;
    },
  }),
  col({
    id: "ports", priority: 3, header: h("ports"), width: "minmax(7.5rem, 0.9fr)",
    sort: (r) => list<SlicePort>(r.obj, "ports")[0]?.port,
    text: (r) => slicePorts(r.obj).join(" "),
    cell: (r) => <Some items={slicePorts(r.obj)} chars={13} details={slicePortDetails(r.obj)} />,
  }),
  col({
    id: "addresses", priority: 4, header: h("addresses"), width: "minmax(9rem, 1.3fr)",
    sort: (r) => sliceAddresses(r.obj)[0],
    text: (r) => sliceAddresses(r.obj).join(" "),
    cell: (r) => <Some items={sliceAddresses(r.obj)} chars={20} />,
  }),
  col({
    id: "managedBy", header: h("managedBy"), width: "minmax(8rem, 1fr)", wide: true,
    sort: (r) => r.obj.metadata.labels?.["endpointslice.kubernetes.io/managed-by"],
    cell: (r) => <Mono className="block text-content-secondary">{r.obj.metadata.labels?.["endpointslice.kubernetes.io/managed-by"] || "–"}</Mono>,
  }),
];

export const NETWORK_EXTRAS: Record<string, KindExtras> = {
  services: { columns: services, actions: serviceActions },
  ingresses: { columns: ingresses },
  ingressclasses: { columns: ingressClasses },
  networkpolicies: { columns: networkPolicies, actions: networkPolicyActions },
  endpointslices: { columns: endpointSlices },
};
