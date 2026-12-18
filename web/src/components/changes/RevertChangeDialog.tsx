// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Undo a recorded change: what it puts back, what the API server says in a
 * dry run, the production and GitOps notices, then the revert. KubeGlass
 * refuses when the same fields changed again since, so a revert never
 * undoes a later change as well.
 */
import { dump } from "js-yaml";
import { CheckCircle2, ChevronDown, ChevronRight, CircleAlert, Loader2, ShieldX } from "lucide-react";
import { lazy, memo, Suspense, useMemo, useState } from "react";
import { Link } from "react-router";

import { ChangeFields } from "@/components/changes/ChangeFields";
import { GuardNotices, useGuard } from "@/components/dialogs/GuardNotices";
import { kubeToast } from "@/components/notifications/Toast";
import { Button } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import type { ChangeEntry } from "@/hooks/observability/useChanges";
import { changedSincePaths, useRevertChange, useRevertPreview } from "@/hooks/operations/useRevertChange";
import { t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { ApiError } from "@/lib/api";
import { changeAge } from "@/lib/change-history";
import { fieldLabel } from "@/lib/change-text";
import { plainError } from "@/lib/plain-error";

const ResourceDiffViewer = lazy(() => import("@/components/resources/ResourceDiffViewer").then((m) => ({ default: m.ResourceDiffViewer })));

const yaml = (o: unknown) => (o ? dump(o, { lineWidth: -1, noRefs: true }) : "");

/** The field paths a 409 named, in words where KubeGlass knows them. */
function changedSinceText(paths: string[], kind: string): string {
  return paths.map((p) => fieldLabel(p, kind)).join(", ");
}

export const RevertChangeDialog = memo(function RevertChangeDialog({ change, open, onClose }: {
  change: ChangeEntry;
  open: boolean;
  onClose: () => void;
}) {
  const preview = useRevertPreview(change, open);
  const revert = useRevertChange();
  const [showDiff, setShowDiff] = useState(false);
  const target = preview.data?.before ?? preview.data?.after;
  const guard = useMemo(() => (target ? { objects: [target] } : {}), [target]);
  const { notices } = useGuard(guard);
  const object = `${change.kind}/${change.name}`;
  const historyHref = hrefFor({ kind: change.kind, namespace: change.namespace, name: change.name }, { tab: "history" });
  const since = changedSincePaths(preview.error);
  const refused = preview.error instanceof ApiError && preview.error.status === 403;
  const refusedDetail = refused ? plainError(preview.error).detail : undefined;
  const before = useMemo(() => yaml(preview.data?.before), [preview.data]);
  const after = useMemo(() => yaml(preview.data?.after), [preview.data]);

  const run = () => {
    revert.mutate(change, {
      onSuccess: () => {
        kubeToast.success(change.action === "deleted" ? t("revert.restored", { object }) : t("revert.done", { object }));
        onClose();
      },
      onError: (e) => kubeToast.apiError(t("revert.failed", { object }), e),
    });
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={change.action === "deleted" ? t("revert.titleRestore", { object }) : t("revert.title", { object })}
      description={t("revert.when", { ago: changeAge(change), namespace: change.namespace ?? "" })}
      size="xl"
      busy={revert.isPending}
    >
      <div className="space-y-3">
        {change.action === "deleted" ? (
          <p className="text-sm text-content-secondary">{t("revert.restoreBody")}</p>
        ) : (
          <>
            <p className="text-sm text-content-secondary">{change.revision && change.source ? t("revert.bodyRevision") : t("revert.body")}</p>
            <ChangeFields change={change} reverse />
          </>
        )}
        <GuardNotices notices={notices} />

        {preview.isLoading && (
          <p className="flex items-center gap-2 text-xs text-content-tertiary">
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
            {t("revert.checking")}
          </p>
        )}
        {since && (
          <div role="alert" className="flex gap-2 rounded-lg bg-status-error-muted px-3 py-2 text-xs text-content">
            <CircleAlert className="mt-px size-3.5 shrink-0 text-status-error" aria-hidden />
            <span>
              {t("revert.changedSince", { fields: changedSinceText(since, change.kind) })}{" "}
              {historyHref && <Link to={historyHref} className="text-content-link hover:underline" onClick={onClose}>{t("revert.openHistory")}</Link>}
            </span>
          </div>
        )}
        {preview.error && !since && (refused ? (
          // Refused as the app's other refusals are: what you may not do, and the API server's words under Details.
          <div role="alert" className="flex gap-2 rounded-lg bg-status-warning-muted px-3 py-2 text-xs text-content">
            <ShieldX className="mt-px size-3.5 shrink-0 text-status-warning" aria-hidden />
            <div className="min-w-0 space-y-1">
              <p>{change.action === "deleted" ? t("revert.mayNotRestore", { object, namespace: change.namespace ?? "" }) : t("revert.mayNotChange", { object, namespace: change.namespace ?? "" })}</p>
              {refusedDetail && (
                <details className="text-content-tertiary">
                  <summary className="cursor-pointer select-none hover:text-content-secondary">{t("listState.details")}</summary>
                  <p className="mt-1 break-words font-mono">{refusedDetail}</p>
                </details>
              )}
            </div>
          </div>
        ) : (
          <div role="alert" className="flex gap-2 rounded-lg bg-status-error-muted px-3 py-2 text-xs text-content">
            <CircleAlert className="mt-px size-3.5 shrink-0 text-status-error" aria-hidden />
            <span>{preview.error.message}</span>
          </div>
        ))}
        {preview.data && (
          <div className="space-y-2">
            <p className="flex items-center gap-2 text-xs text-content-secondary">
              <CheckCircle2 className="size-3.5 text-status-success" aria-hidden />
              {t("revert.dryRunOk")}
            </p>
            {before && after && before !== after && (
              <>
                <button type="button" className="flex items-center gap-1 text-xs text-content-link hover:underline" aria-expanded={showDiff} onClick={() => setShowDiff((v) => !v)}>
                  {showDiff ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
                  {t("revert.showDiff")}
                </button>
                {showDiff && (
                  <Suspense fallback={<Loader2 className="size-4 animate-spin text-content-tertiary" />}>
                    <ResourceDiffViewer leftYaml={before} rightYaml={after} leftLabel={t("revert.now")} rightLabel={t("revert.afterRevert")} className="h-80" />
                  </Suspense>
                )}
              </>
            )}
          </div>
        )}
      </div>
      <Dialog.Footer>
        <Button onClick={onClose} disabled={revert.isPending}>{t("common.cancel")}</Button>
        <Button variant="primary" onClick={run} disabled={!preview.data || revert.isPending}>
          {revert.isPending && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          {change.action === "deleted" ? t("revert.restore") : t("revert.revert")}
        </Button>
      </Dialog.Footer>
    </Dialog>
  );
});
