// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo, useId } from "react";

import { t } from "@/i18n";
import { formatDateTime } from "@/lib/date-format";
import { cn, formatAge } from "@/lib/utils";

/** A status condition with what it means in words. */
export interface ExplainedCondition {
  type: string;
  status?: string;
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
  tone: "ok" | "warn" | "error";
  /** The state in a few words, e.g. "Can't read its metrics". */
  title: string;
  /** What it means and what to do. */
  explanation?: string;
}

const DOT = { ok: "bg-status-success", warn: "bg-status-warning", error: "bg-status-error" } as const;

/**
 * An object's conditions, each said in words with what it means, then the
 * condition as Kubernetes has it (type, status, reason, since when) and the
 * controller's own message.
 */
export const ConditionList = memo(function ConditionList({ conditions, title }: { conditions: ExplainedCondition[]; title?: string }) {
  const id = useId();
  if (conditions.length === 0) return null;
  return (
    <section className="kg-card-flat space-y-3 p-4" aria-labelledby={id}>
      <h2 id={id} className="kg-section-title">{title ?? t("overviewTab.conditions")}</h2>
      <ul className="space-y-3">
        {conditions.map((c) => (
          <li key={c.type} className="flex gap-2.5">
            <span className={cn("mt-1.5 size-2 shrink-0 rounded-full", DOT[c.tone])} aria-hidden />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <span className={cn("text-sm font-medium", c.tone === "error" ? "text-status-error" : c.tone === "warn" ? "text-status-warning" : "text-content")}>{c.title}</span>
                <span className="kg-text-mono break-words text-content-tertiary">
                  {[`${c.type}=${c.status ?? "Unknown"}`, c.reason].filter(Boolean).join(" · ")}
                  {c.lastTransitionTime && (
                    <>
                      {" · "}
                      <time dateTime={c.lastTransitionTime} title={formatDateTime(c.lastTransitionTime, { seconds: true })}>
                        {t("overviewTab.ago", { age: formatAge(c.lastTransitionTime) })}
                      </time>
                    </>
                  )}
                </span>
              </div>
              {c.explanation && <p className="text-xs text-content-secondary">{c.explanation}</p>}
              {c.message && <p className="break-words font-mono text-xs text-content-tertiary">{c.message}</p>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
});
