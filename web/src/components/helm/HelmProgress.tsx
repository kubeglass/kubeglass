// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a running Helm operation is doing: how long it has run, the steps
 * Helm took, and the object it waits for. The dialog can be closed and it
 * keeps going.
 */
import { CheckCircle2, Circle, Loader2 } from "lucide-react";
import { memo, useMemo } from "react";

import { ProgressBar } from "@/components/ui/ProgressBar";
import { useNow } from "@/hooks/useNow";
import { t } from "@/i18n";

import { describeOperation, type HelmOperation, type HelmProgressEvent } from "./operations";

/** 75 → "1:15". */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

/** One line per step; of the "still waiting for" steps, only the latest. */
export function progressLines(events: readonly HelmProgressEvent[]): string[] {
  const lines: string[] = [];
  let waitingAt = -1;
  for (const ev of events) {
    const object = `${ev.kind ?? ""} ${ev.name ?? ""}`.trim();
    switch (ev.step) {
      case "chart": lines.push(t("helmProgress.chart")); break;
      case "create": lines.push(t("helmProgress.create", { count: ev.count ?? 0 })); break;
      case "update": lines.push(t("helmProgress.update", { count: ev.count ?? 0 })); break;
      case "delete": lines.push(t("helmProgress.delete", { object })); break;
      case "wait": lines.push(t("helmProgress.wait", { count: ev.count ?? 0 })); break;
      case "waitDelete": lines.push(t("helmProgress.waitDelete", { count: ev.count ?? 0 })); break;
      case "ready":
        if (waitingAt >= 0) lines.splice(waitingAt, 1);
        waitingAt = -1;
        lines.push(t("helmProgress.ready"));
        break;
      case "waiting": {
        const line = t("helmProgress.waiting", { object, status: ev.status ?? "" });
        if (waitingAt >= 0) lines[waitingAt] = line;
        else waitingAt = lines.push(line) - 1;
        break;
      }
    }
  }
  return lines;
}

export const HelmProgress = memo(function HelmProgress({ op }: { op: HelmOperation }) {
  const now = useNow(1000);
  const lines = useMemo(() => progressLines(op.events), [op.events]);
  const running = op.status === "running";
  const elapsed = formatElapsed((op.finishedAt ?? now) - op.startedAt);
  return (
    <section className="space-y-3 p-4" aria-label={t("helmProgress.title")}>
      <div className="flex items-center gap-2 text-sm font-medium text-content">
        {running ? <Loader2 className="size-4 animate-spin text-accent" aria-hidden /> : <CheckCircle2 className="size-4 text-status-success" aria-hidden />}
        <span role="status">{describeOperation(op, running ? "running" : op.status)}</span>
        <span className="ml-auto font-mono text-xs tabular-nums text-content-tertiary" aria-label={t("helmProgress.elapsed", { time: elapsed })}>{elapsed}</span>
      </div>
      {running && <ProgressBar indeterminate size="sm" label={t("helmProgress.title")} />}
      {lines.length > 0 && (
        <ol className="space-y-1.5 text-xs text-content-secondary" aria-label={t("helmProgress.steps")}>
          {lines.map((line, i) => {
            const last = i === lines.length - 1;
            return (
              <li key={`${i}-${line}`} className="flex items-start gap-2">
                {last && running
                  ? <Circle className="mt-0.5 size-3 shrink-0 text-accent" aria-hidden />
                  : <CheckCircle2 className="mt-0.5 size-3 shrink-0 text-status-success" aria-hidden />}
                <span className="min-w-0 break-words">{line}</span>
              </li>
            );
          })}
        </ol>
      )}
      {running && (
        <p className="text-xs text-content-tertiary">
          {op.wait ? t("helmProgress.waitHint") : t("helmProgress.hint")}
        </p>
      )}
    </section>
  );
});
