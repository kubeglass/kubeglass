// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowRight, ExternalLink, Globe, Lock, Unlock } from "lucide-react";
import { memo } from "react";

import { t } from "@/i18n";
import { apiClient } from "@/lib/api";
import type { Ingress } from "@/types/kubernetes";

import { DrillableLink } from "./DrillableLink";
import { MetaRow } from "./shared";
interface IngressClassLike {
  metadata: { name: string; annotations?: Record<string, string> };
}

/** The cluster's IngressClasses; undefined while unknown (loading, or not allowed to list them). */
function useIngressClasses(): IngressClassLike[] | undefined {
  const { data } = useQuery({
    queryKey: ["ingress-classes"],
    queryFn: async ({ signal }) => (await apiClient.get<{ data?: IngressClassLike[] }>("/api/v1/objects/networking.k8s.io/v1/ingressclasses", { signal }))?.data ?? [],
    staleTime: 5 * 60_000,
    retry: false,
  });
  return data;
}

const isDefaultClass = (c: IngressClassLike) => c.metadata.annotations?.["ingressclass.kubernetes.io/is-default-class"] === "true";

/**
 * Whether a controller will pick the Ingress up, when that can be told from
 * its class: none named and none in the cluster (or none the default), or
 * a spec.ingressClassName the cluster doesn't have. An Ingress with an
 * address is served, and one named in the old kubernetes.io/ingress.class
 * annotation is matched by the controllers against their own flag, not
 * against IngressClass objects. Undefined when it is served as far as
 * KubeGlass can tell, or the classes can't be read. definite: no
 * controller will serve it, so no address is coming.
 */
export function ingressClassProblem(
  named: string | undefined,
  classes: IngressClassLike[] | undefined,
  { annotated = false, addressed = false }: { annotated?: boolean; addressed?: boolean } = {},
): { text: string; definite?: boolean; defaultClass?: string } | undefined {
  if (!classes) return undefined;
  if (named) {
    if (annotated || addressed || classes.some((c) => c.metadata.name === named)) return undefined;
    return { text: t("ingressOverview.classMissing", { name: named }), definite: true };
  }
  const fallback = classes.find(isDefaultClass);
  if (fallback) return { text: "", defaultClass: fallback.metadata.name };
  if (addressed) return undefined;
  if (classes.length === 0) return { text: t("ingressOverview.noClassAtAll") };
  return { text: t("ingressOverview.noDefaultClass", { classes: classes.map((c) => c.metadata.name).join(", ") }) };
}

/** Shows ingress details: class badge, TLS status, LB status, routing rules, and TLS configuration. */
export const IngressOverview = memo(function IngressOverview({ data, namespace }: { data: Ingress; namespace?: string }) {
  const rules = data?.spec?.rules ?? [];
  const tls = data?.spec?.tls ?? [];
  const annotation = data?.metadata?.annotations?.["kubernetes.io/ingress.class"];
  const named = data?.spec?.ingressClassName ?? annotation;
  const lbStatus = data?.status?.loadBalancer?.ingress ?? [];
  const classProblem = ingressClassProblem(named, useIngressClasses(), { annotated: !data?.spec?.ingressClassName && !!annotation, addressed: lbStatus.length > 0 });
  const ingressClass = named ?? (classProblem?.defaultClass ? t("ingressOverview.defaultClass", { name: classProblem.defaultClass }) : "-");
  const hasTLS = tls.length > 0;
  // Nothing will serve it: no address is coming, so it isn't "pending".
  const unserved = !!classProblem?.definite;

  return (
    <div className="kg-card-flat p-4 space-y-3">
      {/* Header with TLS badge */}
      <div className="flex items-center justify-between">
        <h2 className="kg-section-title">
          <Globe className="w-4 h-4" />
          {t("ingressOverview.ingressInfo")}
        </h2>
        <div className="flex items-center gap-2">
          {ingressClass !== "-" && (
            <span className="kg-badge text-xs text-accent bg-accent-muted font-mono">{ingressClass}</span>
          )}
          {hasTLS ? (
            <span className="kg-badge text-xs text-status-success bg-status-success-muted">
              <Lock className="w-3 h-3" />{/* i18n-ignore */}
              TLS
            </span>
          ) : (
            <span className="kg-badge text-xs text-content-tertiary bg-surface-inset">
              <Unlock className="w-3 h-3" />
              {t("ingressOverview.noTls")}
            </span>
          )}
        </div>
      </div>

      {/* Key details */}
      <dl className="space-y-2 text-sm">
        <MetaRow label={t("ingressOverview.ingressClass")} value={ingressClass} />
        {!!classProblem?.text && (
          <div role="note" className="flex items-start gap-1.5 rounded-md bg-status-warning-muted px-2 py-1.5 text-xs text-status-warning">
            <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden />
            <span>{classProblem?.text}</span>
          </div>
        )}
        <div className="flex items-baseline justify-between py-1 border-b border-border">
          <dt className="text-content-tertiary text-xs">{t("ingressOverview.lbStatus")}</dt>
          <dd className="text-xs text-right font-mono">
            {lbStatus.length > 0 ? (
              <span className="text-status-success">
                {lbStatus.map((i: { hostname?: string; ip?: string }) => i.hostname || i.ip).join(", ")}
              </span>
            ) : unserved ? (
              <span className="text-content-tertiary">{t("ingressOverview.noAddress")}</span>
            ) : (
              <span className="text-status-warning italic">{t("common.pending")}</span>
            )}
          </dd>
        </div>
        <MetaRow label={t("ingressOverview.rules")} value={String(rules.length)} />
        <MetaRow label={t("ingressOverview.tlsEntries")} value={String(tls.length)} />
      </dl>

      {/* Rules */}
      {rules.length > 0 && (
        <div>
          <h3 className="text-xs text-content-tertiary mb-2">{t("ingressOverview.routingRules", { count: rules.length })}</h3>
          <div className="space-y-2">
            {rules.map((rule: { host?: string; http?: { paths?: Array<{ path?: string; pathType?: string; backend?: { service?: { name?: string; port?: { number?: number; name?: string } } } }> } }, i: number) => (
              <div key={i} className="p-3 rounded-lg bg-surface-inset border border-border space-y-2">
                <div className="flex items-center gap-2">
                  {rule.host && /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(rule.host) ? (
                    <a
                      href={`${hasTLS ? "https" : "http"}://${rule.host}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs font-medium text-accent hover:underline font-mono flex items-center gap-1"
                    >
                      {rule.host}
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  ) : (
                    <span className="text-xs font-medium text-content font-mono">{rule.host ?? "*"}</span>
                  )}
                </div>
                <div className="space-y-1">
                  {(rule.http?.paths ?? []).map((path: { path?: string; pathType?: string; backend?: { service?: { name?: string; port?: { number?: number; name?: string } } } }, pi: number) => (
                    <div key={pi} className="flex items-center gap-2 text-xs text-content-secondary">
                      <span className="font-mono text-content-tertiary min-w-[80px]">{path.path ?? "/"}</span>
                      {path.pathType && (
                        <span className="kg-badge text-xs text-content-tertiary bg-surface-secondary">{path.pathType}</span>
                      )}
                      <ArrowRight className="w-3 h-3 text-content-tertiary shrink-0" />
                      <span className="font-mono inline-flex items-center gap-0.5">
                        {path.backend?.service?.name ? (
                          <DrillableLink
                            kind="service"
                            name={path.backend.service.name}
                            namespace={namespace ?? data?.metadata?.namespace ?? ""}
                            displayText={`${path.backend.service.name}:${path.backend?.service?.port?.number ?? path.backend?.service?.port?.name ?? "-"}`}
                          />
                        ) : (
                          <span className="text-content-tertiary">-</span>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TLS */}
      {tls.length > 0 && (
        <div>
          <h3 className="text-xs text-content-tertiary mb-2 flex items-center gap-1.5">
            <Lock className="w-3 h-3 text-status-success" />
            {t("ingressOverview.tlsConfiguration")}
          </h3>
          <div className="space-y-1.5">
            {tls.map((item: { hosts?: string[]; secretName?: string }, i: number) => (
              <div key={i} className="flex items-center gap-3 text-xs p-2 rounded-md bg-surface-inset">
                <div className="flex-1">
                  <span className="text-content-secondary font-mono">{(item.hosts ?? []).join(", ") || "*"}</span>
                </div>
                <span className="text-content-tertiary text-xs inline-flex items-center gap-1">
                  {t("ingressOverview.secret")}{" "}
                  {item.secretName ? (
                    <DrillableLink kind="secret" name={item.secretName} namespace={namespace ?? data?.metadata?.namespace ?? ""} />
                  ) : (
                    "-"
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
});