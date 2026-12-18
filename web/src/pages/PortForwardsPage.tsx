// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Clusters › Port forwards: every forward this KubeGlass runs, where it
 * listens and what it reaches, with Stop and Restart. Forwards that ended
 * by themselves (their pod went away, the 12-hour limit, a restart of
 * KubeGlass) stay for a day, so they can be started again.
 */
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeftRight, Check, Copy, ExternalLink, Play, RotateCcw, Unplug, X } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { kubeToast } from "@/components/notifications/Toast";
import { EmptyState } from "@/components/shared/EmptyState";
import { Button } from "@/components/ui";
import {
  dismissEndedForward,
  type ForwardEnd,
  type PortForward,
  portForwardURL,
  restartPortForward,
  stopPortForward,
  useEndedForwards,
  useForwardContexts,
  useForwardEnds,
  usePortForwardAvailable,
  usePortForwards,
} from "@/hooks/operations/usePortForwards";
import { useReadOnly, useWhoAmI } from "@/hooks/security/usePermissions";
import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { scopedHref } from "@/hooks/ui/useScopedHref";
import { useDraftSearchParam } from "@/hooks/useDraftSearchParam";
import { useSharedNow } from "@/hooks/useNow";
import { t } from "@/i18n";
import { objectHref } from "@/kinds/paths";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { writeClipboard } from "@/lib/clipboard";
import { formatDateTime } from "@/lib/date-format";
import { cn, formatAge } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

interface Row {
  f: PortForward;
  /** When it ended, for one that is no longer running. */
  endedAt?: string;
  /** Why it ended, when the server knows. */
  end?: ForwardEnd;
  context?: string;
}

/** Why a forward ended, in words. */
function endText(end: ForwardEnd, f: PortForward): string {
  const pod = end.pod || f.pod;
  switch (end.reason) {
    case "pod_gone":
      return t("portForwards.reason.podGone", { pod });
    case "no_ready_pod":
      return t("portForwards.reason.noReadyPod", { service: f.service ?? pod });
    case "lifetime":
      return t("portForwards.reason.lifetime");
    case "cluster_removed":
      return t("portForwards.reason.clusterRemoved", { cluster: end.detail || "" });
    default:
      return t("portForwards.reason.connectionLost", { pod });
  }
}

/** "11h" until a time, in the Age column's style. */
function timeLeft(until: string, now: number): string {
  const ms = Date.parse(until) - now;
  return ms > 0 ? formatAge(new Date(now - ms)) : "0s";
}

function CopyURL({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        writeClipboard(url).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }, () => kubeToast.error(t("portForwards.copyFailed")));
      }}
      className="inline-flex size-6 shrink-0 items-center justify-center rounded text-content-tertiary hover:bg-surface-inset hover:text-content"
      title={t("portForward.copyUrl")}
      aria-label={t("portForwards.copyUrlOf", { url })}
    >
      {copied ? <Check className="size-3.5 text-status-success" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
    </button>
  );
}

export default function PortForwardsPage() {
  const available = usePortForwardAvailable();
  const { data: whoami } = useWhoAmI();
  const forwards = usePortForwards();
  const ended = useEndedForwards();
  // In the address, so Back from a forward's target keeps it.
  const { draft: filter, setDraft: setFilter } = useDraftSearchParam("q");
  const ends = useForwardEnds();
  const contexts = useForwardContexts();
  const currentContext = useAppStore((s) => s.currentContext);
  const readOnly = useReadOnly();
  const queryClient = useQueryClient();
  const registry = useKindRegistry();
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const now = useSharedNow(30_000);
  const [busy, setBusy] = useState<Set<string>>(new Set());

  const rows = useMemo<Row[]>(() => [
    ...forwards.map((f) => ({ f, context: contexts[f.id] })),
    ...ended.map((f) => ({ f, endedAt: f.endedAt, end: ends[f.id], context: contexts[f.id] })),
  ], [forwards, ended, ends, contexts]);

  const track = useCallback(async (id: string, work: () => Promise<unknown>) => {
    setBusy((b) => new Set(b).add(id));
    try {
      await work();
    } finally {
      setBusy((b) => {
        const next = new Set(b);
        next.delete(id);
        return next;
      });
    }
  }, []);

  const stop = useCallback((f: PortForward) => track(f.id, async () => {
    try {
      await stopPortForward(queryClient, f.id);
      kubeToast.success(t("portForward.stoppedForwardOnLocalhost", { localPort: String(f.localPort) }));
    } catch (err) {
      kubeToast.apiError(t("portForward.failedToStopForward", { localPort: String(f.localPort) }), err);
    }
  }), [queryClient, track]);

  const restart = useCallback((row: Row) => track(row.f.id, async () => {
    try {
      const fwd = await restartPortForward(queryClient, row.f, !row.endedAt);
      kubeToast.success(t("portForwards.restarted", { localPort: String(fwd?.localPort ?? row.f.localPort) }));
    } catch (err) {
      kubeToast.apiError(t("portForwards.restartFailed", { localPort: String(row.f.localPort) }), err);
    }
  }), [queryClient, track]);

  const stopAll = useCallback(() => {
    for (const f of forwards) void stop(f);
  }, [forwards, stop]);

  // On the forward's own cluster, which the list shows beside it.
  const targetHref = useCallback((kind: "services" | "pods", namespace: string, name: string, context?: string) => {
    const k = registry.resolve(kind);
    if (!k) return undefined;
    const href = objectHref(k, namespace, name);
    return context && context !== currentContext ? scopedHref(href, { ctx: context, multipleClusters: true }) : href;
  }, [registry, currentContext]);

  const columns = useMemo<TableColumn<Row>[]>(() => {
    const target = (r: Row) => r.f.service ?? r.f.pod;
    const where = (r: Row) => [r.f.namespace, r.context].filter(Boolean).join(" · ");
    const targetLine = (r: Row) => {
      const kind = r.f.service ? "services" : "pods";
      const href = targetHref(kind, r.f.namespace, target(r), r.context);
      const label = `${r.f.service ? t("portForwards.kindService") : t("portForwards.kindPod")} ${target(r)}:${r.f.servicePort ?? r.f.remotePort}`;
      return href ? <Link to={href} className="truncate font-mono text-content hover:text-content-link hover:underline">{label}</Link> : <span className="truncate font-mono">{label}</span>;
    };
    return [
      {
        key: "local", width: "minmax(11rem, 1fr)", primary: true,
        label: t("portForwards.local"),
        sortValue: (r) => r.f.localPort,
        searchValue: (r) => `localhost:${r.f.localPort} ${target(r)} ${r.f.pod} ${r.f.namespace} ${r.context ?? ""}`,
        render: (r) => {
          const url = portForwardURL(r.f);
          return (
            <span className="block min-w-0 py-0.5">
              <span className="flex min-w-0 items-center gap-1">
                {/* A phone has no Status column: a dot says it. */}
                {isMobile && <span className={cn("mr-0.5 size-2 shrink-0 rounded-full", r.endedAt ? "bg-status-warning" : "bg-status-success")} aria-hidden />}
                {r.endedAt ? (
                  <span className="truncate font-mono text-content-tertiary">{/* i18n-ignore */}localhost:{r.f.localPort}</span>
                ) : (
                  <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex min-w-0 items-center gap-1 font-mono text-content-link hover:underline" title={t("portForward.openInBrowser")}>
                    <span className="truncate">{/* i18n-ignore */}localhost:{r.f.localPort}</span>
                    <ExternalLink className="size-3 shrink-0" aria-hidden />
                  </a>
                )}
                {!r.endedAt && <CopyURL url={url} />}
              </span>
              {/* A phone has no Target column: the target goes under the address. */}
              {isMobile && (
                <span className="block truncate text-xs text-content-tertiary">
                  {[r.endedAt && !r.end && t("portForwards.ended"), `${target(r)}:${r.f.servicePort ?? r.f.remotePort}`, where(r)].filter(Boolean).join(" · ")}
                </span>
              )}
              {isMobile && r.end && <span className="block whitespace-normal text-xs text-content-secondary" title={r.end.detail || undefined}>{endText(r.end, r.f)}</span>}
              {isMobile && !r.endedAt && (r.f.moving || r.f.moved) && (
                <span className="block whitespace-normal text-xs text-content-secondary">
                  {r.f.moving ? t("portForwards.moving") : r.f.moved && t("portForwards.moved", { pod: r.f.pod, age: formatAge(r.f.moved.at) })}
                </span>
              )}
            </span>
          );
        },
      },
      {
        key: "target", width: "minmax(14rem, 2fr)",
        label: t("portForwards.target"),
        sortValue: (r) => `${r.f.namespace}/${target(r)}`,
        searchValue: (r) => `${target(r)} ${r.f.pod} ${r.f.namespace} ${r.context ?? ""}`,
        render: (r) => (
          <span className="block min-w-0 py-0.5">
            <span className="flex min-w-0">{targetLine(r)}</span>
            <span className="block truncate text-xs text-content-tertiary">
              {[r.f.namespace, r.context, r.f.service && t("portForwards.viaPod", { pod: r.f.pod, port: String(r.f.remotePort) })].filter(Boolean).join(" · ")}
            </span>
          </span>
        ),
      },
      {
        key: "status", width: "minmax(9rem, 1fr)",
        label: t("portForwards.status"),
        sortValue: (r) => (r.endedAt ? 1 : 0),
        searchValue: (r) => (r.endedAt ? `${t("portForwards.ended")} ${r.end ? endText(r.end, r.f) : ""}` : t("portForwards.active")),
        render: (r) => (
          <span className="block py-0.5">
            <span className="flex items-center gap-1.5">
              <span className={cn("size-2 shrink-0 rounded-full", r.endedAt || r.f.moving ? "bg-status-warning" : "bg-status-success")} aria-hidden />
              {r.endedAt ? t("portForwards.ended") : r.f.moving ? t("portForwards.moving") : t("portForwards.active")}
            </span>
            {r.endedAt ? (
              <>
                <span className="block text-xs text-content-tertiary" title={formatDateTime(r.endedAt, { seconds: true })}>
                  {t("portForwards.endedAgo", { age: formatAge(r.endedAt) })}
                </span>
                {r.end && <span className="block whitespace-normal text-xs text-content-secondary" title={r.end.detail || undefined}>{endText(r.end, r.f)}</span>}
              </>
            ) : r.f.moved && !r.f.moving ? (
              <span className="block whitespace-normal text-xs text-content-tertiary" title={t("portForwards.movedFrom", { from: r.f.moved.from, to: r.f.pod })}>
                {t("portForwards.moved", { pod: r.f.pod, age: formatAge(r.f.moved.at) })}
              </span>
            ) : !r.f.moving && (
              <span className="block text-xs text-content-tertiary" title={formatDateTime(r.f.expiresAt, { seconds: true })}>
                {t("portForwards.closesIn", { left: timeLeft(r.f.expiresAt, now) })}
              </span>
            )}
          </span>
        ),
      },
      {
        key: "started", width: "6rem",
        label: t("portForwards.started"),
        sortValue: (r) => r.f.createdAt,
        render: (r) => <time dateTime={r.f.createdAt} title={formatDateTime(r.f.createdAt, { seconds: true })} className="tabular-nums text-content-secondary">{formatAge(r.f.createdAt)}</time>,
      },
      {
        key: "actions", width: "12rem", mobile: true, sortable: false, hideable: false,
        label: t("portForwards.actions"),
        render: (r) => {
          const otherCluster = !!r.context && !!currentContext && r.context !== currentContext;
          const cantStart = readOnly || otherCluster;
          // A forward this browser didn't start, or saw end, names no cluster: it starts on the one in view.
          const startTitle = readOnly ? t("portForwards.readOnly")
            : otherCluster ? t("portForwards.otherCluster", { cluster: r.context })
            : !r.context && currentContext ? t("portForwards.startsInView", { cluster: currentContext })
            : undefined;
          const working = busy.has(r.f.id);
          return (
            <span className="flex items-center gap-1">
              <Button
                size="xs" variant="ghost" disabled={cantStart || working}
                onClick={() => void restart(r)}
                title={startTitle ?? (r.endedAt ? t("portForwards.startAgain") : t("portForwards.restart"))}
                aria-label={t("portForwards.actionOn", { action: r.endedAt ? t("portForwards.startAgain") : t("portForwards.restart"), port: String(r.f.localPort) })}
                iconLeft={r.endedAt ? <Play className="size-3.5" aria-hidden /> : <RotateCcw className="size-3.5" aria-hidden />}
              >
                <span className="max-sm:sr-only">{r.endedAt ? t("portForwards.startAgain") : t("portForwards.restart")}</span>
              </Button>
              {r.endedAt ? (
                <Button
                  size="xs" variant="ghost"
                  onClick={() => dismissEndedForward(r.f.id)}
                  title={t("portForwards.remove")}
                  aria-label={t("portForwards.actionOn", { action: t("portForwards.remove"), port: String(r.f.localPort) })}
                  iconLeft={<X className="size-3.5" aria-hidden />}
                >
                  <span className="max-sm:sr-only">{t("portForwards.remove")}</span>
                </Button>
              ) : (
                <Button
                  size="xs" variant="ghost" disabled={working}
                  className="hover:!text-status-error"
                  onClick={() => void stop(r.f)}
                  title={t("portForward.stopForward")}
                  aria-label={t("portForwards.actionOn", { action: t("portForwards.stop"), port: String(r.f.localPort) })}
                  iconLeft={<Unplug className="size-3.5" aria-hidden />}
                >
                  <span className="max-sm:sr-only">{t("portForwards.stop")}</span>
                </Button>
              )}
            </span>
          );
        },
      },
    ];
  }, [isMobile, now, currentContext, readOnly, busy, restart, stop, targetHref]);

  if (whoami && !available) {
    return (
      <EmptyState
        icon={<ArrowLeftRight className="size-6 text-content-tertiary" aria-hidden />}
        title={t("portForwards.unavailableTitle")}
        description={whoami.readOnly ? t("portForwards.unavailableReadOnly") : t("portForwards.unavailableBody")}
      />
    );
  }

  if (rows.length === 0) {
    const coarse = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;
    return (
      <EmptyState
        icon={<ArrowLeftRight className="size-6 text-content-tertiary" aria-hidden />}
        title={t("portForwards.emptyTitle")}
        description={coarse ? t("portForwards.emptyBodyTouch") : t("portForwards.emptyBody")}
        action={{ label: t("portForwards.openPods"), onClick: () => void navigate("/resources/pods") }}
        secondaryAction={{ label: t("portForwards.openServices"), onClick: () => void navigate("/resources/services") }}
      />
    );
  }

  return (
    <div className="space-y-2">
      <p className="text-xs text-content-tertiary">{t("portForwards.note")}</p>
      <DataTable<Row>
        label={t("portForwards.title")}
        columns={columns}
        data={rows}
        rowKey={(r) => r.f.id}
        rowTone={(r) => (r.endedAt ? "warn" : undefined)}
        defaultSort={{ column: "" }}
        tableId="port-forwards"
        exportName="port-forwards"
        filterPlaceholder={t("portForwards.filter")}
        filter={filter}
        onFilterChange={setFilter}
        statusAccessor={(r) => (r.endedAt ? t("portForwards.ended") : t("portForwards.active"))}
        toolbar={forwards.length > 1 ? (
          <Button size="sm" onClick={stopAll} iconLeft={<Unplug className="size-3.5" aria-hidden />}>
            {t("portForwards.stopAll", { count: forwards.length })}
          </Button>
        ) : undefined}
      />
    </div>
  );
}
