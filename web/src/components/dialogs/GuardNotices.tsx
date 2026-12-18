// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The cluster, production and GitOps notices a dialog shows before a change (lib/change-guard.ts). */
import { GitBranch, Server, ShieldAlert } from "lucide-react";
import { useMemo } from "react";

import { t } from "@/i18n";
import { type ChangeGuard, guardForClusters, type GuardNotice } from "@/lib/change-guard";
import { marksFor } from "@/lib/cluster-marks";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

/** The notices for a change to the current cluster (or the clusters the guard names), and the text to type first, if any. */
export function useGuard(guard: ChangeGuard | undefined): { notices: GuardNotice[]; typeText?: string } {
  const current = useAppStore((s) => s.currentContext);
  // Tests stub the store without marks.
  const allMarks = useAppStore((s) => s.clusterMarks);
  return useMemo(() => {
    if (!guard) return { notices: [] };
    const clusters = guard.clusters?.length ? guard.clusters : [current];
    return guardForClusters(guard, clusters.map((cluster) => ({ cluster, marks: marksFor(cluster, allMarks?.[cluster]) })), current);
  }, [guard, current, allMarks]);
}

const NOTICE_STYLE: Record<GuardNotice["kind"], string> = {
  production: "bg-status-error-muted",
  gitops: "bg-status-warning-muted",
  cluster: "bg-surface-inset",
};

export function GuardNotices({ notices, id, className }: { notices: GuardNotice[]; id?: string; className?: string }) {
  const current = useAppStore((s) => s.currentContext);
  const setClusterMark = useAppStore((s) => s.setClusterMark);
  if (notices.length === 0) return null;
  return (
    <ul id={id} className={cn("space-y-2", className)}>
      {notices.map((n) => (
        <li key={`${n.kind}:${n.cluster ?? ""}`} className={cn("flex items-start gap-2 rounded-lg px-3 py-2 text-xs text-content", NOTICE_STYLE[n.kind])}>
          {n.kind === "production"
            ? <ShieldAlert className="mt-px size-3.5 shrink-0 text-status-error" aria-hidden />
            : n.kind === "cluster"
              ? <Server className="mt-px size-3.5 shrink-0 text-content-secondary" aria-hidden />
              : <GitBranch className="mt-px size-3.5 shrink-0 text-status-warning" aria-hidden />}
          <span>
            {n.text}
            {n.kind === "production" && n.guessed && (
              <>
                {" "}
                <button type="button" className="text-content-link underline-offset-2 hover:underline" onClick={() => setClusterMark(n.cluster ?? current, { production: false })}>
                  {t("changeGuard.notProduction")}
                </button>
              </>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}
