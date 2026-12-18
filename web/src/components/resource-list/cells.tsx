// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo, type ReactNode } from "react";
import { Link } from "react-router";

import { isNoiseMessage } from "@/components/problems/ProblemEvidence";
import { AgeText } from "@/components/shared/AgeText";
import { MiddleTruncate } from "@/components/ui/MiddleTruncate";
import { t } from "@/i18n";
import { listHref } from "@/kinds/paths";
import { problemCountLabel, problemExplanation, problemLabel, stateLabel, TONE_DOT, TONE_TEXT } from "@/kinds/status";
import type { KindDef, Row } from "@/kinds/types";
import type { TableColumn } from "@/kinds/useObjects";
import { problemContainerName } from "@/lib/pod-containers";
import { cn, formatAge } from "@/lib/utils";

/**
 * The name, and under it what's wrong when something is. The name's link
 * covers the whole row (see .kg-list-row), so the row opens like a link:
 * click, Cmd-click, middle-click and "Copy link" all work. A long name is
 * cut in the middle, so a pod's suffix that tells replicas apart stays.
 * With namespace, the second line starts with it: a list of several
 * namespaces that has no room for their column. With detail, that line
 * is the kind's own, up to two lines long: an event's reason and message
 * on a phone.
 *
 * With link in place of href, the text names another object (an event's)
 * and links to it, only as wide as the text; the row opens through the
 * link DataList puts under the cells (rowHref).
 */
export const NameCell = memo(function NameCell({ row, href, link, text, withState, namespace, detail, onOpen }: {
  row: Row;
  /** The object's page: the name's link, which covers the row. */
  href?: string;
  /** Without href, the other object's page the text links to; plain text when it has none. */
  link?: string;
  text?: string;
  withState?: boolean;
  namespace?: string;
  /** In place of the state: what the kind's columns say where they have no room. */
  detail?: ReactNode;
  /** Opens the object beside the list; a click with a modifier still follows the link. */
  onOpen?: (row: Row) => void;
}) {
  const { summary } = row;
  // A workload's pods' problem reads as theirs: "2 pods crash-looping".
  const problem = summary && row.ownedProblems ? problemCountLabel(summary, row.ownedProblems) : problemLabel(summary);
  // The kubelet's "back-off 5m0s restarting…" says only what the problem does.
  const message = isNoiseMessage(summary?.problem, summary?.message) ? "" : summary?.message ?? "";
  const tone = summary?.tone ?? "neutral";
  const explanation = problemExplanation(summary);
  const restarts = restartsLine(row);
  const inNamespace = namespace ? <span className="text-content-tertiary">{namespace} · </span> : null;
  const stateLine = !problem && !detail && withState && summary?.state;
  const name = <MiddleTruncate text={text ?? row.obj.metadata.name} />;
  return (
    <div className="min-w-0">
      {href ? (
        <Link
          to={href}
          className="kg-list-link block min-w-0 font-mono text-[0.8125rem] text-content"
          data-row-link=""
          onClick={onOpen ? (e) => {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            onOpen(row);
          } : undefined}
        >
          {name}
        </Link>
      ) : link ? (
        // 24 px tall for a finger (WCAG 2.5.8), without making the row taller.
        <Link to={link} className="kg-list-above -my-0.5 block w-fit max-w-full py-0.5 font-mono text-[0.8125rem] leading-5 text-content-link hover:underline">
          {name}
        </Link>
      ) : (
        <div className="font-mono text-[0.8125rem] text-content">{name}</div>
      )}
      {stateLine && (
        <div className={cn("truncate text-xs", TONE_TEXT[tone])}>{inNamespace}{stateLabel(summary)}{summary.ready ? <span className="text-content-tertiary"> · {summary.ready}</span> : null}</div>
      )}
      {!problem && detail && <div className="line-clamp-2 whitespace-normal break-words text-xs">{inNamespace}{detail}</div>}
      {!problem && !stateLine && !detail && namespace && <div className="truncate text-xs text-content-tertiary">{namespace}</div>}
      {problem && (
        <div
          className={cn("truncate text-xs", TONE_TEXT[tone])}
          title={[explanation, message].filter(Boolean).join("\n\n")}
        >
          {inNamespace}
          {problem}
          {summary?.container && <span className="text-content-secondary"> · {problemContainerName(row.obj, summary.container)}</span>}
          {restarts && <span className="text-content-secondary"> · {restarts}</span>}
          {message && <span className="text-content-secondary"> · {message}</span>}
        </div>
      )}
    </div>
  );
});

/**
 * "383 restarts in 3d": how often a pod's containers restarted since it
 * started, which says more about a crash loop than when the last one began.
 */
export function restartsLine(row: Row): string {
  const n = row.summary?.restarts ?? 0;
  const started = (row.obj.status as { startTime?: string } | undefined)?.startTime ?? row.obj.metadata.creationTimestamp;
  if (n <= 0 || !started) return "";
  return t("resourceList.restartsIn", { count: n, duration: formatAge(started) });
}

/**
 * The state with its dot. A long one (Init:CrashLoopBackOff) is cut with
 * an ellipsis: the cell's width bounds the text, and the list shows a cut
 * cell's whole text on hover and keyboard focus (DataList).
 */
export const StatusCell = memo(function StatusCell({ row }: { row: Row }) {
  const { summary } = row;
  if (!summary?.state) return <span className="text-content-tertiary">–</span>;
  return (
    <span className={cn("flex min-w-0 max-w-full items-center gap-1.5", TONE_TEXT[summary.tone])}>
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[summary.tone])} />
      <span className="min-w-0 truncate">{stateLabel(summary)}</span>
    </span>
  );
});

/** The namespace, as a link that narrows the list to it. */
export const NamespaceCell = memo(function NamespaceCell({ kind, row }: { kind: KindDef; row: Row }) {
  const ns = row.obj.metadata.namespace;
  if (!ns) return null;
  return (
    <Link
      to={listHref(kind, { ns })}
      className="kg-list-above block truncate font-mono text-xs text-content-secondary hover:text-content hover:underline"
      title={t("resourceList.onlyNamespace", { namespace: ns })}
    >
      {ns}
    </Link>
  );
});

export const AgeCell = memo(function AgeCell({ row }: { row: Row }) {
  const ts = row.obj.metadata.creationTimestamp;
  return ts ? <AgeText date={ts} className="tabular-nums text-content-secondary" /> : null;
});

/**
 * A printer column cell as text: strings as they are, lists joined with
 * commas, and anything else (numbers, objects) as JSON.
 */
export function printerCellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(printerCellText).join(", ");
  return JSON.stringify(value);
}

/** A cell from the API server's printer columns (kubectl get). */
export function PrinterCell({ column, value }: { column: TableColumn; value: unknown }) {
  if (value === null || value === undefined || value === "") return <span className="text-content-tertiary">–</span>;
  const text = printerCellText(value);
  return <div className={cn("truncate", (column.type === "integer" || column.type === "number") && "tabular-nums")} title={text}>{text}</div>;
}
