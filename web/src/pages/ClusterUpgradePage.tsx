// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Clusters › Upgrade check: what stands between this cluster and the next
 * Kubernetes minor. The checklist says what to do; the tables show the API
 * versions that go away (and whether anything still uses them) and how far
 * each kubelet would be behind afterward.
 */
import { AlertTriangle, CheckCircle2, Info, XCircle } from "lucide-react";
import { memo, useMemo } from "react";

import { EmptyState } from "@/components/shared/EmptyState";
import { PageScaffold } from "@/components/shared/PageScaffold";
import { QueryError } from "@/components/shared/QueryError";
import { ScrollX } from "@/components/shared/ScrollX";
import { Skeleton } from "@/components/shared/TableSkeleton";
import { type DeprecatedAPIInfo, type NodeVersionInfo, type ReadinessCheck, useUpgradeReadiness } from "@/hooks/operations/useUpgradeReadiness";
import { hasMessage, t } from "@/i18n";
import { cn } from "@/lib/utils";

const CHECK_LOOK: Record<ReadinessCheck["status"], { icon: typeof CheckCircle2; color: string }> = {
  pass: { icon: CheckCircle2, color: "text-status-success" },
  warn: { icon: AlertTriangle, color: "text-status-warning" },
  fail: { icon: XCircle, color: "text-status-error" },
  info: { icon: Info, color: "text-content-tertiary" },
};

/** Worst first, so what blocks the upgrade is at the top. */
const CHECK_ORDER: Record<ReadinessCheck["status"], number> = { fail: 0, warn: 1, info: 2, pass: 3 };

const minor = (v: string) => /(\d+)\.(\d+)/.exec(v)?.slice(1, 3).join(".") ?? v;

/**
 * A check's title, and its detail when that is the same for every cluster,
 * in the UI language. The server sends English, which is kept for checks this
 * build doesn't know and for details built from the cluster's own data.
 */
function checkText(check: ReadinessCheck, field: "title" | "detail"): string {
  const key = `upgrade.check.${check.id}.${field}`;
  return hasMessage(key) ? t(key) : check[field];
}

const detailKey = (code: string) => `upgrade.detail.${code}`;
const known = (code: string) => hasMessage(detailKey(code)) || hasMessage(`${detailKey(code)}_other`);

/** A list of names from the server: "a, b" and, past five, "a, b, c, d, e and 3 more". */
function namesText(params: Record<string, string>): string {
  const more = Number(params.more ?? 0);
  return more > 0 ? t("upgrade.detail.namesMore", { names: params.names ?? "", count: more }) : (params.names ?? "");
}

/**
 * A check's detail in the UI language, from the parts the server sends with
 * it; its English when there are none, or one this build has no words for.
 */
function detailText(check: ReadinessCheck): string {
  const parts = check.detailParts;
  if (!parts?.length || !parts.every((p) => known(p.code))) return checkText(check, "detail");
  return parts
    .map(({ code, params = {} }) => t(detailKey(code), {
      ...params,
      ...("names" in params ? { names: namesText(params) } : {}),
      ...("count" in params ? { count: Number(params.count) } : {}),
    }))
    .join(" ")
    // Japanese and Chinese sentences follow each other without a space.
    .replace(/([。！？]) /g, "$1");
}

function Check({ check }: { check: ReadinessCheck }) {
  const look = CHECK_LOOK[check.status] ?? CHECK_LOOK.info;
  return (
    <li className="flex gap-3 px-4 py-3">
      <look.icon className={cn("mt-0.5 size-4 shrink-0", look.color)} aria-hidden />
      <div className="min-w-0">
        <p className="text-[0.8125rem] font-medium text-content">{checkText(check, "title")}</p>
        {/* API names (validatingadmissionpolicies.v1beta1.admissionregistration.k8s.io) break anywhere on a phone. */}
        <p className="text-[0.8125rem] text-content-secondary wrap-anywhere">{detailText(check)}</p>
      </div>
    </li>
  );
}

function Panel({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-border bg-surface" aria-label={title}>
      <h2 className="flex items-center gap-2 border-b border-border px-4 py-2.5 text-sm font-semibold text-content">
        {title}
        {count !== undefined && <span className="font-normal text-content-tertiary">{count}</span>}
      </h2>
      {children}
    </section>
  );
}

function DeprecatedRow({ api, usageKnown }: { api: DeprecatedAPIInfo; usageKnown: boolean }) {
  const gv = api.group ? `${api.group}/${api.version}` : api.version;
  return (
    <tr className="border-b border-border/60 last:border-b-0">
      <td className="px-4 py-2">
        <div className="text-[0.8125rem] text-content">{api.kind ?? api.resource}</div>
        <div className="font-mono text-xs text-content-tertiary">{gv}</div>
      </td>
      <td className={cn("px-4 py-2 text-[0.8125rem] tabular-nums", api.removedByTarget ? "text-status-error" : "text-content-secondary")}>
        {api.removedIn ? (api.removedByTarget ? t("upgrade.removedByTarget", { version: api.removedIn }) : api.removedIn) : <span className="text-content-tertiary">–</span>}
        {api.warning && <div className="text-xs text-content-tertiary">{api.warning}</div>}
      </td>
      <td className="px-4 py-2 font-mono text-xs text-content-secondary">{api.replacement ?? api.preferredVersion ?? "–"}</td>
      <td className="px-4 py-2 text-[0.8125rem]">
        {!usageKnown || api.requested === undefined ? (
          <span className="text-content-tertiary">–</span>
        ) : api.requested ? (
          <span className={api.removedByTarget ? "text-status-error" : "text-status-warning"}>{t("upgrade.inUse")}</span>
        ) : (
          <span className="text-content-secondary">{t("upgrade.notUsed")}</span>
        )}
      </td>
    </tr>
  );
}

/** "same", "1 behind", or "1 ahead" (a kubelet newer than the control plane isn't supported). */
function skewText(skew: number): string {
  if (skew === 0) return t("upgrade.same");
  return skew > 0 ? t("upgrade.behind", { count: skew }) : t("upgrade.ahead", { count: -skew });
}

function NodeRow({ node, target }: { node: NodeVersionInfo; target?: string }) {
  return (
    <tr className="border-b border-border/60 last:border-b-0">
      <td className="px-4 py-2 font-mono text-[0.8125rem] text-content">{node.name}</td>
      <td className="px-4 py-2 font-mono text-xs text-content-secondary">{node.kubeletVersion}</td>
      <td className={cn("px-4 py-2 text-[0.8125rem]", node.skewOK ? "text-content-secondary" : "text-status-error")}>{skewText(node.skew)}</td>
      <td className="px-4 py-2 text-[0.8125rem]">
        {node.skewOKAfterUpgrade === undefined || !target ? (
          <span className="text-content-tertiary">–</span>
        ) : node.skewOKAfterUpgrade ? (
          <span className="text-content-secondary">{t("upgrade.fine")}</span>
        ) : (
          <span className="text-status-error">{t("upgrade.tooFarBehind")}</span>
        )}
      </td>
      <td className="hidden px-4 py-2 text-xs text-content-tertiary lg:table-cell">{node.osImage} · {node.containerRuntime}</td>
    </tr>
  );
}

const ClusterUpgradePage = memo(function ClusterUpgradePage() {
  const { data, isLoading, isError, error, refetch } = useUpgradeReadiness();
  const checks = useMemo(() => [...(data?.checks ?? [])].sort((a, b) => CHECK_ORDER[a.status] - CHECK_ORDER[b.status]), [data]);

  if (isLoading) {
    return (
      <div className="space-y-3" aria-busy aria-label={t("upgrade.loadingUpgradeReadinessData")}>
        <Skeleton className="h-6 w-80" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }
  if (isError) return <QueryError error={error} onRetry={() => void refetch()} />;
  if (!data) return <EmptyState title={t("upgrade.noUpgradeData")} description={t("upgrade.upgradeReadinessDataIs")} />;

  const target = data.targetVersion;
  const removedInUse = data.deprecatedApis.filter((a) => a.removedByTarget && a.requested);
  // Only failed checks block the upgrade; warnings (being far behind, say) are things to look at.
  const blocking = checks.filter((c) => c.status === "fail").length;
  const warnings = checks.filter((c) => c.status === "warn").length;
  const usageKnown = data.usageKnown ?? false;
  const from = minor(data.controlPlaneVersion);
  const verdict = !target
    ? t("upgrade.verdictLatest", { version: from })
    : blocking > 0
      ? t("upgrade.verdictBlocked", { count: blocking, from, to: target })
      : removedInUse.length > 0
        ? t("upgrade.verdictRemovedInUse", { count: removedInUse.length, to: target })
        : warnings > 0
          ? t("upgrade.verdictReadyWarnings", { count: warnings, from, to: target })
          : t("upgrade.verdictReady", { from, to: target });

  return (
    <PageScaffold destinationId="clusters.upgrade">
      <div className="max-w-[1100px] space-y-4">
        <p role="status" className={cn("text-sm", blocking > 0 || removedInUse.length > 0 ? "text-status-error" : "text-content")}>
          {verdict}
        </p>

        <Panel title={t("upgrade.readinessChecklist")} count={checks.length}>
          <ul className="divide-y divide-border/70">{checks.map((c) => <Check key={c.id} check={c} />)}</ul>
        </Panel>

        {data.deprecatedApis.length > 0 && (
          <Panel title={t("upgrade.deprecatedApiVersions")} count={data.deprecatedApis.length}>
            {!usageKnown && <p className="border-b border-border px-4 py-2 text-xs text-content-tertiary">{t("upgrade.usageUnknown")}</p>}
            <ScrollX label={t("upgrade.deprecatedApiVersions")}>
              <table className="w-full text-left">
                <thead className="border-b border-border text-xs font-medium text-content-tertiary">
                  <tr>
                    <th className="px-4 py-2 font-medium">{t("upgrade.api")}</th>
                    <th className="px-4 py-2 font-medium">{t("upgrade.removedIn")}</th>
                    <th className="px-4 py-2 font-medium">{t("upgrade.useInstead")}</th>
                    <th className="px-4 py-2 font-medium">{t("upgrade.usage")}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.deprecatedApis.map((a) => <DeprecatedRow key={`${a.group}/${a.version}/${a.resource}`} api={a} usageKnown={usageKnown} />)}
                </tbody>
              </table>
            </ScrollX>
          </Panel>
        )}

        <Panel title={t("upgrade.nodeVersions")} count={data.nodes.length}>
          {data.nodes.length === 0 ? (
            <p className="px-4 py-5 text-sm text-content-secondary">{t("upgrade.noNodeDataAvailable")}</p>
          ) : (
            <ScrollX label={t("upgrade.nodeVersions")}>
              <table className="w-full text-left">
                <thead className="border-b border-border text-xs font-medium text-content-tertiary">
                  <tr>
                    <th className="px-4 py-2 font-medium">{t("upgrade.node")}</th>
                    <th className="px-4 py-2 font-medium">{t("upgrade.kubelet")}</th>
                    <th className="px-4 py-2 font-medium">{t("upgrade.skew")}</th>
                    <th className="px-4 py-2 font-medium">{target ? t("upgrade.afterUpgrade", { version: target }) : t("upgrade.afterUpgradeNone")}</th>
                    <th className="hidden px-4 py-2 font-medium lg:table-cell">{t("upgrade.os")}</th>
                  </tr>
                </thead>
                <tbody>{data.nodes.map((n) => <NodeRow key={n.name} node={n} target={target} />)}</tbody>
              </table>
            </ScrollX>
          )}
        </Panel>
      </div>
    </PageScaffold>
  );
});

export default ClusterUpgradePage;
