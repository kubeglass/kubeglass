// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * An EndpointSlice: its ports and its endpoints, each with its addresses,
 * whether it is ready, serving or terminating, and the pod and node it is.
 */
import { memo, useId } from "react";
import { Link } from "react-router";

import { ScrollX } from "@/components/shared/ScrollX";
import { t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import type { KubeObject } from "@/kinds/types";
import { cn } from "@/lib/utils";

import { MetaRow } from "./shared";

/** An endpoint of an EndpointSlice; ports are its slice's, where endpoints of several slices are listed together. */
export interface SliceEndpoint {
  addresses?: string[];
  conditions?: { ready?: boolean; serving?: boolean; terminating?: boolean };
  targetRef?: { kind?: string; name?: string; namespace?: string };
  nodeName?: string;
  zone?: string;
}

/** An EndpointSlice port. */
export interface SlicePort {
  name?: string;
  port?: number;
  protocol?: string;
}

const TH = "py-1.5 pr-3 text-left text-xs font-medium text-content-tertiary";
const TD = "py-1.5 pr-3 align-top text-xs";

/** A slice's port as kubectl writes it: "http 8080/TCP". */
export const portText = (p: SlicePort) => `${p.name ? `${p.name} ` : ""}${p.port ?? "*"}/${p.protocol ?? "TCP"}`;

/** Whether an endpoint takes new connections: ready, which unset counts as, as kube-proxy reads it. */
export const endpointReady = (c: SliceEndpoint["conditions"]) => !c?.terminating && c?.ready !== false;

/** An endpoint's state as the slice's conditions say it; ready unset counts as ready, as kube-proxy reads it. */
function stateOf(c: SliceEndpoint["conditions"]): { text: string; tone: string } {
  if (c?.terminating) return { text: c.serving ? t("endpointSliceOverview.terminatingServing") : t("endpointSliceOverview.terminating"), tone: "text-status-warning" };
  if (c?.ready === false) return { text: t("endpointSliceOverview.notReady"), tone: "text-status-error" };
  return { text: t("endpointSliceOverview.ready"), tone: "text-content-secondary" };
}

/**
 * Endpoints, each with its addresses, whether it is ready, serving or
 * terminating, and the pod and node it is; with ports, each one's slice's.
 */
export function EndpointsTable({ endpoints, namespace, ports }: { endpoints: readonly (SliceEndpoint & { ports?: SlicePort[] })[]; namespace: string; ports?: boolean }) {
  return (
    <ScrollX label={t("endpointSliceOverview.endpoints")}>
      <table className="w-full" aria-label={t("endpointSliceOverview.endpoints")}>
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className={TH}>{t("endpointSliceOverview.addresses")}</th>
            {ports && <th scope="col" className={TH}>{t("endpointSliceOverview.ports")}</th>}
            <th scope="col" className={TH}>{t("endpointSliceOverview.state")}</th>
            <th scope="col" className={TH}>{t("endpointSliceOverview.target")}</th>
            <th scope="col" className={TH}>{t("endpointSliceOverview.node")}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {endpoints.map((ep, i) => {
            const state = stateOf(ep.conditions);
            const ref = ep.targetRef;
            const href = ref?.kind && ref.name ? hrefFor({ kind: ref.kind, apiVersion: "v1", namespace: ref.namespace ?? namespace, name: ref.name }) : undefined;
            return (
              <tr key={`${(ep.addresses ?? []).join(",")}/${i}`}>
                <td className={cn(TD, "break-all font-mono text-content")}>{(ep.addresses ?? []).join(", ")}</td>
                {ports && <td className={cn(TD, "font-mono text-content-secondary")}>{(ep.ports ?? []).map(portText).join(", ") || "-"}</td>}
                <td className={cn(TD, state.tone)}>{state.text}</td>
                <td className={cn(TD, "break-all font-mono")}>
                  {ref?.name ? (href ? <Link to={href} className="inline-flex min-h-6 items-center text-content-link hover:underline">{ref.name}</Link> : ref.name) : <span className="text-content-tertiary">-</span>}
                </td>
                <td className={cn(TD, "font-mono text-content-secondary")}>{[ep.nodeName, ep.zone].filter(Boolean).join(" · ") || "-"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </ScrollX>
  );
}

export const EndpointSliceOverview = memo(function EndpointSliceOverview({ data, namespace }: { data: KubeObject; namespace: string }) {
  const id = useId();
  const slice = data as unknown as { addressType?: string; ports?: SlicePort[]; endpoints?: SliceEndpoint[] };
  const ports = slice.ports ?? [];
  const endpoints = slice.endpoints ?? [];
  return (
    <section className="kg-card-flat space-y-3 p-4" aria-labelledby={id}>
      <h2 id={id} className="kg-section-title">{t("endpointSliceOverview.title")}</h2>
      <dl className="text-sm">
        <MetaRow label={t("endpointSliceOverview.addressType")} value={slice.addressType ?? "-"} />
        <MetaRow label={t("endpointSliceOverview.ports")}>
          {ports.length === 0
            ? <span className="text-content-tertiary">-</span>
            : <span className="font-mono">{ports.map(portText).join(", ")}</span>}
        </MetaRow>
      </dl>
      {endpoints.length === 0 ? (
        <p className="text-xs text-content-tertiary">{t("endpointSliceOverview.noEndpoints")}</p>
      ) : (
        <EndpointsTable endpoints={endpoints} namespace={namespace} />
      )}
    </section>
  );
});
