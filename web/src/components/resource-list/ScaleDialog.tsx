// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Scales one workload or several to a replica count, as kubectl scale does.
 * It says when the cluster is production, GitOps may put the count back or
 * a HorizontalPodAutoscaler owns the count, and on production scaling to
 * zero asks for the name first.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Gauge, Loader2, Minus, Plus } from "lucide-react";
import { memo, useId, useMemo, useState } from "react";
import { Link } from "react-router";

import { GuardNotices, useGuard } from "@/components/dialogs/GuardNotices";
import { kubeToast } from "@/components/notifications/Toast";
import { Button } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import { t, Trans } from "@/i18n";
import { objectHref } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import type { KindDef, KubeObject, Row } from "@/kinds/types";
import { apiClient, P } from "@/lib/api";
import { runBulk } from "@/lib/bulk";
import { isOtherCluster, withCluster } from "@/lib/list-clusters";
import { markPending } from "@/lib/pending-rollouts";
import { useAppStore } from "@/stores/appStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

import { clustersOf, displayName, namesList } from "./objectNames";

/** The replica count a workload asks for: spec.replicas, 1 when unset. */
export function desiredReplicas(row: Row): number {
  const r = (row.obj.spec as { replicas?: number } | undefined)?.replicas;
  return typeof r === "number" ? r : 1;
}

interface Hpa extends KubeObject {
  spec?: { scaleTargetRef?: { kind?: string; name?: string }; minReplicas?: number; maxReplicas?: number };
  /** The cluster it was read from, when the rows are another cluster's (Row.cluster). */
  cluster?: string;
}

/**
 * The HorizontalPodAutoscalers that set the replica count of these rows:
 * they put it back within minutes of a manual scale. An autoscaler counts
 * for the rows of its own cluster only.
 */
export function scalingHpas(hpas: readonly Hpa[], kind: string, rows: readonly Row[]): Hpa[] {
  return hpas.filter((h) => {
    const ref = h.spec?.scaleTargetRef;
    return ref?.kind === kind && rows.some((r) => (r.cluster ?? "") === (h.cluster ?? "") && r.obj.metadata.name === ref.name && (r.obj.metadata.namespace ?? "") === (h.metadata.namespace ?? ""));
  });
}

function useScalingHpas(kind: KindDef, rows: Row[]): Hpa[] {
  // Each cluster's namespaces, read on that cluster.
  const places = useMemo(() => {
    const seen = new Map<string, { cluster?: string; namespace: string }>();
    for (const r of rows) {
      const place = { cluster: r.cluster, namespace: r.obj.metadata.namespace ?? "" };
      seen.set(`${place.cluster ?? ""}/${place.namespace}`, place);
    }
    return [...seen.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [rows]);
  const { data } = useQuery({
    queryKey: ["scale-hpas", ...places.map(([key]) => key)],
    queryFn: async ({ signal }) => {
      const lists = await Promise.allSettled(places.map(async ([, { cluster, namespace }]) => {
        const res = await apiClient.get<{ data?: Hpa[] }>(`/api/v1/objects/autoscaling/v2/horizontalpodautoscalers?namespace=${encodeURIComponent(namespace)}`, { signal, cluster });
        return (res?.data ?? []).map((h) => ({ ...h, cluster }));
      }));
      // No access to autoscalers: nothing to warn about.
      return lists.flatMap((l) => (l.status === "fulfilled" ? l.value : []));
    },
    staleTime: 30_000,
  });
  return useMemo(() => scalingHpas(data ?? [], kind.kind, rows), [data, kind.kind, rows]);
}

export const ScaleDialog = memo(function ScaleDialog({ kind, rows, onClose, onDone }: {
  kind: KindDef;
  rows: Row[];
  onClose: () => void;
  /** Called with the new count once every row scaled, instead of the toast (a detail page offers undo). */
  onDone?: (replicas: number) => void;
}) {
  const queryClient = useQueryClient();
  const one = rows.length === 1 ? rows[0] : undefined;
  const hpas = useScalingHpas(kind, rows);
  const hpaKind = currentRegistry().resolve("horizontalpodautoscalers");
  const context = useAppStore((s) => s.currentContext);
  const current = one ? desiredReplicas(one) : undefined;
  const [value, setValue] = useState(current === undefined ? "" : String(current));
  // Digits only: "1.5", "-1" and "2e3" are no replica count. An input
  // method's full-width digits ("５") read as digits.
  const typedCount = value.normalize("NFKC").trim();
  const replicas = /^\d+$/.test(typedCount) ? Number(typedCount) : NaN;
  const notCount = typedCount !== "" && Number.isNaN(replicas);
  const notCountId = useId();
  const valid = Number.isInteger(replicas) && replicas >= 0 && replicas !== current;
  const guard = useMemo(() => ({ objects: rows.map((r) => r.obj), destructive: replicas === 0, typeName: one?.obj.metadata.name, clusters: clustersOf(rows) }), [rows, replicas, one]);
  const { notices, typeText } = useGuard(guard);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const canSubmit = valid && !busy && (!typeText || typed === typeText);

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    const results = await runBulk(rows, (r) => apiClient.put(`/api/v1/namespaces/${P(r.obj.metadata.namespace ?? "")}/${P(kind.resource)}/${P(r.obj.metadata.name)}/scale`, { replicas }, { cluster: r.cluster }), {
      progress: (done, count) => t("resourceList.scale.progress", { done, count }),
    });
    setBusy(false);
    const failed = results.flatMap((r, i) => (r.status === "rejected" ? [{ row: rows[i]!, reason: r.reason as unknown }] : []));
    void queryClient.invalidateQueries({ queryKey: ["objects", kind.group, kind.resource] });
    // Their pages show the scale under way until the status catches up; a
    // row already at the count has nothing to wait for (and no new generation).
    results.forEach((r, i) => {
      const row = rows[i]!;
      const { obj, cluster } = row;
      if (r.status === "fulfilled" && desiredReplicas(row) !== replicas) markPending(kind.kind, obj.metadata.namespace ?? "", obj.metadata.name, { action: "scale", replicas, generation: (obj.metadata as { generation?: number }).generation ?? 0 }, cluster);
    });
    if (failed.length === 0) {
      const previousReplicas = one ? desiredReplicas(one) : undefined;
      if (onDone) onDone(replicas);
      else if (one && !isOtherCluster(one, context) && previousReplicas !== undefined) {
        // One object of this cluster: its undo, as on its page, which says it was scaled.
        const { namespace = "", name } = one.obj.metadata;
        useWorkspaceStore.getState().pushUndo({ action: "scale", resourceKind: kind.kind, resourceName: name, namespace, cluster: context, snapshot: "", previousReplicas, replicas, scalePath: `/api/v1/namespaces/${P(namespace)}/${P(kind.resource)}/${P(name)}/scale` });
      } else kubeToast.success(one ? t("resourceList.scale.doneOne", { name: displayName(one), count: replicas }) : t("resourceList.scale.done", { count: rows.length, replicas }));
      onClose();
      return;
    }
    kubeToast.apiError(failed.length === 1 ? t("resourceList.scale.failedOne", { name: displayName(failed[0]!.row) }) : t("resourceList.scale.failed", { count: failed.length }), failed[0]!.reason);
  };

  const step = (by: number) => setValue((v) => {
    const typed = v.normalize("NFKC").trim();
    return String(Math.max(0, (/^\d+$/.test(typed) ? Number(typed) : current ?? 0) + by));
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={one ? t("resourceList.scale.titleOne", { kind: kind.kind, name: one.obj.metadata.name }) : t("resourceList.scale.title", { count: rows.length, kinds: kind.label() })}
      description={one ? t("resourceList.scale.current", { count: current }) : namesList(rows)}
      size="sm"
      preventBackdropClose={busy}
    >
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <div>
          <div className="flex items-end gap-2">
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm font-medium text-content">
              {t("resourceList.scale.replicas")}
              {/* Text, not a number field, which Firefox reads as empty with a letter in it: the dialog couldn't say why Scale was off. */}
              <input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                // Up and Down step the count, as in a number field; with Shift they select, and a composition keeps them.
                onKeyDown={(e) => {
                  if ((e.key !== "ArrowUp" && e.key !== "ArrowDown") || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
                  e.preventDefault();
                  step(e.key === "ArrowUp" ? 1 : -1);
                }}
                aria-invalid={notCount || undefined}
                aria-describedby={notCount ? notCountId : undefined}
                // eslint-disable-next-line jsx-a11y/no-autofocus -- the dialog is for this one field
                autoFocus
                className="kg-input w-full font-normal tabular-nums"
              />
            </label>
            <Button type="button" onClick={() => step(-1)} aria-label={t("resourceList.scale.less")} iconLeft={<Minus className="size-4" />} />
            <Button type="button" onClick={() => step(1)} aria-label={t("resourceList.scale.more")} iconLeft={<Plus className="size-4" />} />
          </div>
          {/* Always there, so a screen reader reads the message as it comes; empty, it takes no room. */}
          <p id={notCountId} role="status" className="text-xs text-status-error [&:not(:empty)]:mt-2">{notCount ? t("resourceList.scale.notCount", { value: typedCount }) : null}</p>
        </div>
        {replicas === 0 && <p className="text-xs text-status-warning">{t("resourceList.scale.zero")}</p>}
        {hpas.map((h) => (
          <p key={`${h.metadata.namespace}/${h.metadata.name}`} role="note" className="flex gap-2 rounded-lg border border-status-warning/30 bg-status-warning-muted px-3 py-2 text-xs text-content">
            <Gauge className="mt-px size-3.5 shrink-0 text-status-warning" aria-hidden />
            <span>
              <Trans
                k="resourceList.scale.hpa"
                values={{
                  hpa: hpaKind
                    ? <Link to={withCluster(objectHref(hpaKind, h.metadata.namespace, h.metadata.name), h.cluster && h.cluster !== context ? h.cluster : undefined)} className="font-mono font-medium text-content underline underline-offset-2" onClick={onClose}>{h.metadata.name}</Link>
                    : <span className="font-mono">{h.metadata.name}</span>,
                  min: h.spec?.minReplicas ?? 1,
                  max: h.spec?.maxReplicas ?? "?",
                }}
              />
            </span>
          </p>
        ))}
        <GuardNotices notices={notices} />
        {typeText && (
          <label className="block space-y-2 text-xs text-content-secondary">
            <Trans k="confirmDialog.typeToConfirm" values={{ text: <code className="whitespace-nowrap rounded bg-surface-inset px-1.5 py-0.5 font-mono text-status-error">{typeText}</code> }} />
            <input type="text" value={typed} onChange={(e) => setTyped(e.target.value)} className="kg-input w-full font-mono text-sm" autoComplete="off" spellCheck={false} />
          </label>
        )}
        <Dialog.Footer>
          <Button type="button" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
          <Button type="submit" variant="primary" disabled={!canSubmit}>
            {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            {t("resourceList.scale.submit")}
          </Button>
        </Dialog.Footer>
      </form>
    </Dialog>
  );
});
