// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The Overview on days nothing is broken: rollouts under way, things
 * getting worse before they become problems (restarts, busy nodes, APIs the
 * next Kubernetes removes), the namespaces you pinned and what you opened
 * last. Each section shows only when it has something to say.
 */
import { Activity, ArrowUpCircle, Cpu, History, Pin, RefreshCw } from "lucide-react";
import { type ElementType, memo, useMemo } from "react";
import { Link } from "react-router";

import { useProblemInbox } from "@/hooks/cluster/useProblemInbox";
import { useNodes, usePods, useProbeFailureEvents } from "@/hooks/kube-query";
import { useNodeMetrics } from "@/hooks/observability/useMetrics";
import { useUpgradeReadiness } from "@/hooks/operations/useUpgradeReadiness";
import { useScopedHref } from "@/hooks/ui/useScopedHref";
import { useNow } from "@/hooks/useNow";
import { t } from "@/i18n";
import { objectHref } from "@/kinds/paths";
import { TONE_DOT } from "@/kinds/status";
import type { Row } from "@/kinds/types";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { useObjects } from "@/kinds/useObjects";
import { findFlaky } from "@/lib/flaky";
import { cn, formatAge } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

/** Node CPU or memory use from which the node is worth a look. */
const BUSY_NODE = 85;
const SHOWN = 5;

function Card({ id, title, icon: Icon, children, more }: { id: string; title: string; icon: ElementType; children: React.ReactNode; more?: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="rounded-lg border border-border bg-surface">
      <h2 id={id} className="flex items-center gap-2 border-b border-border px-4 py-2.5 text-sm font-semibold text-content">
        <Icon className="size-4 text-content-tertiary" aria-hidden />
        <span className="flex-1">{title}</span>
        {more}
      </h2>
      {children}
    </section>
  );
}

/** Deployments, StatefulSets and DaemonSets rolling out now; one being deleted, which is Terminating in that tone too, isn't. */
export const RollingOut = memo(function RollingOut({ namespace }: { namespace: string }) {
  const registry = useKindRegistry();
  const scoped = useScopedHref();
  const deployments = useObjects(registry.resolve("deployments"), { namespace });
  const statefulSets = useObjects(registry.resolve("statefulsets"), { namespace });
  const daemonSets = useObjects(registry.resolve("daemonsets"), { namespace });
  const rows = useMemo(() => {
    const all: { kind: string; row: Row }[] = [];
    for (const [kind, q] of [["deployments", deployments], ["statefulsets", statefulSets], ["daemonsets", daemonSets]] as const) {
      for (const row of q.data?.rows ?? []) if (row.summary?.tone === "progress" && !row.obj.metadata.deletionTimestamp) all.push({ kind, row });
    }
    return all;
  }, [deployments, statefulSets, daemonSets]);
  if (rows.length === 0) return null;
  return (
    <Card id="rolling-out" title={t("overviewExtras.rollingOut")} icon={RefreshCw}>
      <ul className="divide-y divide-border/60">
        {rows.slice(0, SHOWN).map(({ kind, row }) => {
          const def = registry.resolve(kind);
          const { name, namespace: ns } = row.obj.metadata;
          return (
            <li key={`${kind}/${ns}/${name}`} className="flex items-baseline gap-3 px-4 py-2 text-xs">
              <span className={cn("size-1.5 shrink-0 self-center rounded-full", TONE_DOT.progress)} aria-hidden />
              {def ? <Link to={scoped(objectHref(def, ns, name))} className="min-w-0 flex-1 truncate font-mono text-[0.8125rem] text-content hover:underline">{name}</Link> : <span className="flex-1">{name}</span>}
              <span className="text-content-secondary">{row.summary?.ready ? t("overviewExtras.ready", { ready: row.summary.ready }) : row.summary?.state}</span>
              <span className="text-content-tertiary">{[def?.kind, ns].filter(Boolean).join(" · ")}</span>
            </li>
          );
        })}
      </ul>
    </Card>
  );
});

interface Heads {
  key: string;
  icon: ElementType;
  text: string;
  href: string;
}

/** What is getting worse before it becomes a problem. */
export const WorthALook = memo(function WorthALook({ namespace, clusterWide }: { namespace: string; clusterWide: boolean }) {
  const now = useNow();
  const pods = usePods(namespace);
  const events = useProbeFailureEvents(namespace);
  const { data: nodeUsage } = useNodeMetrics(clusterWide);
  const { data: nodes } = useNodes({ enabled: clusterWide });
  const { data: upgrade } = useUpgradeReadiness({ enabled: clusterWide });

  const items = useMemo(() => {
    const out: Heads[] = [];
    // Restarting but running: not a problem yet.
    const flaky = findFlaky(pods.data ?? [], events.data ?? [], now).workloads.filter((w) => !w.inProblems);
    for (const w of flaky.slice(0, 3)) {
      out.push({
        key: `flaky/${w.id}`,
        icon: Activity,
        text: w.restarts > 0 ? t("overviewExtras.restarts", { name: w.name, count: w.restarts }) : t("overviewExtras.probes", { name: w.name, count: w.probeFailures }),
        href: `/monitoring?tab=restarts&q=${encodeURIComponent(w.name)}`,
      });
    }
    // Nodes close to full.
    for (const n of nodes ?? []) {
      const name = n.metadata?.name ?? "";
      const use = nodeUsage?.get(name);
      if (!use) continue;
      const busiest = use.memoryPercent >= use.cpuPercent ? { what: "memory", pct: use.memoryPercent } : { what: "cpu", pct: use.cpuPercent };
      if (busiest.pct >= BUSY_NODE) out.push({ key: `node/${name}`, icon: Cpu, text: t(`overviewExtras.busyNode.${busiest.what}`, { name, percent: Math.round(busiest.pct) }), href: `/resources/nodes/${encodeURIComponent(name)}` });
    }
    // APIs the next minor removes that clients still ask for.
    const removed = (upgrade?.deprecatedApis ?? []).filter((a) => a.removedByTarget && a.requested !== false);
    if (removed.length > 0 && upgrade?.targetVersion) {
      out.push({ key: "deprecated", icon: ArrowUpCircle, text: t("overviewExtras.deprecated", { count: removed.length, version: upgrade.targetVersion }), href: "/clusters?tab=upgrade" });
    }
    return out;
  }, [pods.data, events.data, now, nodes, nodeUsage, upgrade]);

  if (items.length === 0) return null;
  return (
    <Card id="worth-a-look" title={t("overviewExtras.worthALook")} icon={Activity}>
      <ul className="divide-y divide-border/60">
        {items.slice(0, SHOWN).map((i) => (
          <li key={i.key}>
            <Link to={i.href} className="flex items-center gap-3 px-4 py-2 text-xs text-content-secondary hover:bg-surface-hover hover:text-content">
              <i.icon className="size-3.5 shrink-0 text-status-warning" aria-hidden />
              <span className="min-w-0 flex-1">{i.text}</span>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
});

/** The namespaces pinned in the namespace picker, each with what needs attention there. */
export const PinnedNamespaces = memo(function PinnedNamespaces() {
  const pinned = useAppStore((s) => s.pinnedNamespaces);
  const setCurrentNamespace = useAppStore((s) => s.setCurrentNamespace);
  const { rows } = useProblemInbox();
  if (pinned.length === 0) return null;
  return (
    <Card id="pinned-namespaces" title={t("overviewExtras.pinned")} icon={Pin}>
      <ul className="divide-y divide-border/60">
        {pinned.map((ns, i) => {
          const here = rows.filter((r) => r.namespace === ns);
          const errors = here.filter((r) => r.summary.tone === "error").length;
          const tone = errors ? "error" : here.length ? "warn" : "ok";
          return (
            <li key={ns}>
              <button type="button" onClick={() => setCurrentNamespace(ns)} className="flex w-full items-center gap-3 px-4 py-2 text-left text-xs hover:bg-surface-hover">
                <span className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[tone])} aria-hidden />
                <span className="min-w-0 flex-1 truncate font-mono text-[0.8125rem] text-content">{ns}</span>
                <span className="text-content-tertiary">{here.length ? t("overview.problemCount", { count: here.length }) : t("overview.allGood")}</span>
                {i < 9 && <kbd className="rounded border border-border px-1 font-mono text-xs text-content-tertiary" title={t("overviewExtras.pinnedKey", { key: i + 1 })}>{i + 1}</kbd>}
              </button>
            </li>
          );
        })}
      </ul>
    </Card>
  );
});

/** What you opened last, to pick up where you left off. */
export const RecentlyOpened = memo(function RecentlyOpened() {
  const recent = useAppStore((s) => s.recentResources);
  const cluster = useAppStore((s) => s.currentContext);
  const registry = useKindRegistry();
  // This cluster's: another's object of the same name is another object.
  const shown = useMemo(() => recent.filter((r) => r.cluster === cluster).sort((a, b) => b.visitedAt - a.visitedAt).slice(0, SHOWN), [recent, cluster]);
  const scoped = useScopedHref();
  if (shown.length === 0) return null;
  return (
    <Card id="recently-opened" title={t("overviewExtras.recent")} icon={History}>
      <ul className="divide-y divide-border/60">
        {shown.map((r) => (
          <li key={r.path}>
            <Link to={scoped(r.path)} className="flex items-baseline gap-2 px-4 py-2 text-xs hover:bg-surface-hover">
              <span className="min-w-0 flex-1 truncate font-mono text-[0.8125rem] text-content">{r.name}</span>
              <span className="shrink-0 text-content-tertiary">{[registry.resolve(r.kind)?.kind ?? r.kind, r.namespace].filter(Boolean).join(" · ")}</span>
              <time className="shrink-0 text-content-tertiary" dateTime={new Date(r.visitedAt).toISOString()}>{formatAge(new Date(r.visitedAt).toISOString())}</time>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
});
