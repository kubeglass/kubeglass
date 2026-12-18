// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Helm operations left running (their dialog closed), and those that
 * failed meanwhile or whose outcome isn't known, above the releases.
 */
import { AlertCircle, AlertTriangle, Loader2, X } from "lucide-react";
import { memo, useMemo } from "react";

import { useNow } from "@/hooks/useNow";
import { t } from "@/i18n";
import { useAppStore } from "@/stores/appStore";

import { formatElapsed, progressLines } from "./HelmProgress";
import { describeOperation, dismissHelmOperation, useHelmOperations } from "./operations";

export const HelmOperationsBanner = memo(function HelmOperationsBanner() {
  const all = useHelmOperations((s) => s.ops);
  const ops = useMemo(
    () => Object.values(all).filter((o) => o.detached && o.status !== "done").sort((a, b) => a.startedAt - b.startedAt),
    [all],
  );
  const now = useNow(1000);
  // One on another cluster says which.
  const current = useAppStore((s) => s.currentContext);
  if (ops.length === 0) return null;
  return (
    <ul className="space-y-1.5" aria-label={t("helmOps.banner")}>
      {ops.map((op) => {
        const last = progressLines(op.events).at(-1);
        const unknown = op.status === "unknown";
        const ended = op.status !== "running";
        return (
          <li key={op.id} className="flex items-start gap-2 rounded-lg border border-border bg-surface-secondary px-3 py-2 text-xs">
            {unknown
              ? <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-warning" aria-hidden />
              : ended
                ? <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-status-error" aria-hidden />
                : <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-accent" aria-hidden />}
            <div className="min-w-0 flex-1">
              <p className="font-medium text-content">
                {describeOperation(op, op.status, current)}
                {!ended && <span className="ml-2 font-mono tabular-nums text-content-tertiary">{formatElapsed(now - op.startedAt)}</span>}
              </p>
              {unknown
                ? <p className="mt-0.5 break-words text-content-secondary">{op.error}</p>
                : ended
                  ? <p className="mt-0.5 break-words font-mono text-status-error">{op.error}</p>
                  : last && <p className="mt-0.5 truncate text-content-secondary">{last}</p>}
            </div>
            {ended && (
              <button type="button" className="rounded p-0.5 text-content-tertiary hover:bg-surface-inset hover:text-content" onClick={() => dismissHelmOperation(op.id)} aria-label={t("helmOps.dismiss")}>
                <X className="size-3.5" aria-hidden />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
});
