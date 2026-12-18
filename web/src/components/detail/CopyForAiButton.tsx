// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Copy for AI on an object's page: the object as Markdown for an AI chat
 * (lib/copy-for-ai), with its events and the last lines of the containers
 * that failed, read when it is pressed.
 */
import { ClipboardCopy, Loader2 } from "lucide-react";
import { memo, useState } from "react";

import { kubeToast } from "@/components/notifications/Toast";
import { lastRunTarget } from "@/components/problems/ProblemItem";
import { Button } from "@/components/ui";
import { useProblems } from "@/hooks/cluster/useProblems";
import { logLines } from "@/hooks/observability/useLastRunLog";
import { t } from "@/i18n";
import type { Summary } from "@/kinds/types";
import { apiClient } from "@/lib/api";
import { writeClipboardWhenReady } from "@/lib/clipboard";
import { aiMarkdown, type CopiedLog, MAX_EVENTS, MAX_LOG_LINES, MAX_LOGS, podLogTargets, problemRowsAbout } from "@/lib/copy-for-ai";
import { formatBytes } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import type { KubeEvent } from "@/types/cluster";
import type { APIEnvelope } from "@/types/core";

/** Kinds whose events the server gathers from what they own, down to the pods (as the Events tab asks). */
const OWNERS = new Set(["Deployment", "ReplicaSet", "StatefulSet", "DaemonSet", "Job", "CronJob", "Rollout"]);

async function objectEvents(kind: string, name: string, namespace: string): Promise<KubeEvent[]> {
  const q = new URLSearchParams({ involvedKind: kind, involvedName: name });
  if (namespace) {
    q.set("namespace", namespace);
    if (OWNERS.has(kind)) q.set("includeOwned", "true");
  }
  return (await apiClient.get<APIEnvelope<KubeEvent[]>>(`/api/v1/events?${q}`))?.data ?? [];
}

/** A container's last lines: the run asked for, else the other one, as the problem's log tail reads them. */
async function lastLines(namespace: string, target: { pod: string; container?: string; previous: boolean }): Promise<CopiedLog> {
  const read = async (previous: boolean) => {
    const q = new URLSearchParams({ tailLines: String(MAX_LOG_LINES) });
    if (target.container) q.set("container", target.container);
    if (previous) q.set("previous", "true");
    try {
      return logLines(await apiClient.getText(`/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(target.pod)}/log?${q}`));
    } catch {
      // Gone, not started or not allowed: the copy goes without it.
      return [];
    }
  };
  const lines = await read(target.previous);
  if (lines.length > 0) return { ...target, lines };
  return { ...target, previous: !target.previous, lines: await read(!target.previous) };
}

export const CopyForAiButton = memo(function CopyForAiButton({ kind, name, namespace, object, summary }: {
  /** The object's Kind, as its apiVersion/kind say. */
  kind: string;
  name: string;
  namespace: string;
  /** The object as the page has it; without it there is nothing to copy. */
  object: unknown;
  summary?: Summary | null;
}) {
  const cluster = useAppStore((s) => s.currentContext) || undefined;
  // The problem banner's query: the same rows, read once.
  const { data: problems } = useProblems(namespace, !!object);
  const [busy, setBusy] = useState(false);

  const copy = async () => {
    setBusy(true);
    const made = (async () => {
      const rows = problemRowsAbout(problems?.data, kind, namespace, name);
      const fromRows = rows.flatMap((r) => {
        const run = lastRunTarget(r);
        return run && !run.cluster ? [{ pod: run.pod, container: run.container, previous: run.previous }] : [];
      });
      const targets = (kind === "Pod" ? podLogTargets(object) : fromRows)
        .filter((x, i, all) => all.findIndex((y) => y.pod === x.pod && y.container === x.container) === i)
        .slice(0, MAX_LOGS);
      const [events, logs] = await Promise.all([
        objectEvents(kind, name, namespace).catch(() => []),
        Promise.all(targets.map((x) => lastLines(namespace, x))),
      ]);
      return aiMarkdown({ kind, name, namespace: namespace || undefined, cluster, summary, object, problems: rows, events, logs, at: new Date() });
    })();
    try {
      await writeClipboardWhenReady(made.then((m) => m.text));
      const m = await made;
      kubeToast.success(t("copyForAi.copied", {
        size: formatBytes(new TextEncoder().encode(m.text).length),
        events: t("copyForAi.events", { count: m.events }),
        logs: t("copyForAi.logs", { count: m.logs }),
      }));
    } catch {
      kubeToast.error(t("copyForAi.failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button
      size="xs"
      onClick={object && !busy ? () => void copy() : undefined}
      aria-disabled={!object || busy ? true : undefined}
      className={!object ? "!cursor-not-allowed !opacity-50" : undefined}
      title={t("copyForAi.title", { events: MAX_EVENTS, lines: MAX_LOG_LINES, containers: MAX_LOGS })}
      iconLeft={busy ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden /> : <ClipboardCopy className="size-3.5" aria-hidden />}
    >
      {t("copyForAi.label")}
    </Button>
  );
});
