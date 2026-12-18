// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What else a problem row knows, under its explanation: the last thing the
 * container logged, the change that came before it began, the Services it
 * leaves without endpoints, the object's other problems and its firing
 * alerts. The Overview and the detail page's banner both show it.
 */
import { BellRing, ChevronRight, History, Unplug } from "lucide-react";
import { memo, type ReactNode, useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { helmChangeHref } from "@/components/changes/change-href";
import { formatLogTime, splitLogTime } from "@/components/logs/log-time";
import { LiveAge } from "@/components/shared/AgeText";
import { Tooltip } from "@/components/ui/Tooltip";
import type { ProblemRow } from "@/hooks/cluster/useProblems";
import { reasonLine } from "@/hooks/observability/useLastRunLog";
import { type ChangeCommit, useChangeCommit } from "@/hooks/operations/useChangeCommit";
import { useScopedHref } from "@/hooks/ui/useScopedHref";
import { t, Trans } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { problemCountLabel, TONE_TEXT } from "@/kinds/status";
import { changeAge } from "@/lib/change-history";
import { changeSummary } from "@/lib/change-text";
import { isOtherCluster, withCluster } from "@/lib/list-clusters";
import { withoutLeadingTime } from "@/lib/log-utils";
import { cn, formatAge } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

/** Monitoring › Alerts, where a firing alert's labels are and where it can be silenced. */
export const ALERTS_HREF = "/monitoring?tab=alerts";

/**
 * The cluster's message when it says nothing the problem's name doesn't:
 * the kubelet's "back-off 5m0s restarting failed container=…".
 */
export function isNoiseMessage(problem: string | undefined, message: string | undefined): boolean {
  return problem === "CrashLoop" && /^back-off \S+ restarting failed container/i.test(message ?? "");
}

/** One line of a log, the one that says why, in the Overview's row. */
export const LogReason = memo(function LogReason({ lines }: { lines: readonly string[] }) {
  if (lines.length === 0) return null;
  const line = lines[reasonLine(lines)] ?? "";
  return (
    <p className="line-clamp-2 break-words font-mono text-xs text-content-secondary" title={line}>
      <span className="sr-only">{t("problems.lastLogLine")} </span>
      {withoutLeadingTime(line)}
    </p>
  );
});

/** Lines a closed log tail shows up to the one that says why: it and the two before it. */
export const FEW_LOG_LINES = 3;

/**
 * The last lines of a log, the one that says why marked, on a detail page.
 * Open, it shows a few lines before that one and every line after it, in
 * a box of one height (so the page doesn't move when they arrive) that
 * opens scrolled to that line. Long lines wrap. Times read as in the Logs
 * tab (formatLogTime).
 *
 * Given few and onToggle, it starts closed: the line that says why, the
 * lines just before it and, when it wasn't the last, the last line, with
 * a mark for the lines between them, in a box as tall as they are. The
 * rest are a click on "Show more lines" away.
 */
export const LogTail = memo(function LogTail({ lines, shown = 12, few, open = true, onToggle }: {
  lines: readonly string[];
  /** Lines shown around the one that says why when open; those after it are all there. */
  shown?: number;
  /** The lines shown up to the one that says why while it is closed. */
  few?: number;
  open?: boolean;
  onToggle?: (open: boolean) => void;
}) {
  const preRef = useRef<HTMLPreElement>(null);
  const preId = useId();
  const hour12 = useAppStore((s) => s.timeFormat === "12h");
  const reason = reasonLine(lines);
  const last = lines.length - 1;
  const start = Math.max(0, Math.min(lines.length - shown, reason - Math.floor(shown / 2)));
  // Closed: from a few lines before the reason to it, then the last line.
  const from = few ? Math.max(0, reason - (few - 1)) : start;
  const skipped = Math.max(0, last - reason - 1);
  const hidesSome = !!few && (from > start || skipped > 0);
  const toggle = hidesSome && !!onToggle;
  // With nothing to hide it shows every line as they are; with no way to open it, it stays open.
  const closed = !!few && (!hidesSome || (!!onToggle && !open));
  const rows: ({ i: number } | { skipped: number })[] = closed
    ? [
        ...lines.slice(from, reason + 1).map((_, k) => ({ i: from + k })),
        ...(skipped > 0 ? [{ skipped }] : []),
        ...(reason < last ? [{ i: last }] : []),
      ]
    : lines.slice(start).map((_, k) => ({ i: start + k }));
  const scrolls = !closed;
  useLayoutEffect(() => {
    const pre = preRef.current;
    const line = pre?.querySelector<HTMLElement>("[data-reason]");
    if (!pre || !line || !scrolls) return;
    // The line that says why near the bottom, with what led up to it above and what followed below.
    pre.scrollTop = Math.max(0, line.offsetTop + line.offsetHeight - pre.clientHeight + 8);
  }, [lines, scrolls]);
  if (lines.length === 0) return null;
  const box = "relative rounded-md border border-border bg-surface-inset px-3 py-2 font-mono text-xs leading-relaxed text-content-secondary";
  const body = rows.map((row) => {
    if ("skipped" in row) {
      return <div key="skipped" data-skipped="" className="font-sans text-content-tertiary">⋯ {t("problems.linesSkipped", { count: row.skipped })}</div>;
    }
    const { at, text } = splitLogTime(lines[row.i] ?? "");
    return (
      <div key={row.i} data-reason={row.i === reason || undefined} className={cn("whitespace-pre-wrap wrap-anywhere", row.i === reason && "text-status-error")}>
        {at && <time dateTime={at.toISOString()} className="mr-2 text-content-tertiary">{formatLogTime(at, { hour12 })}</time>}
        {text || " "}
      </div>
    );
  });
  return (
    <figure className="space-y-1">
      <figcaption className="flex items-baseline gap-3 text-xs font-medium text-content-tertiary">
        {t("problems.lastRun")}
        {toggle && (
          <button
            type="button"
            className="-my-1 py-1 font-normal text-content-link hover:underline"
            aria-expanded={!closed}
            aria-controls={preId}
            onClick={() => onToggle(closed)}
          >
            {closed ? t("problems.moreLines") : t("problems.fewerLines")}
          </button>
        )}
      </figcaption>
      {scrolls ? (
        /* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll area with no controls takes focus so the keyboard can scroll it (WCAG 2.1.1) */
        <pre ref={preRef} id={preId} tabIndex={0} className={cn(box, "h-40 overflow-auto")}>{body}</pre>
      ) : (
        <pre ref={preRef} id={preId} className={box}>{body}</pre>
      )}
    </figure>
  );
});

/** " · commit a3f8b2c", linked to the Git host when KubeGlass knows it. */
export function CommitLink({ commit }: { commit: ChangeCommit }) {
  const sha = <span className="font-mono">{commit.short}</span>;
  return (
    <span className="text-content-tertiary">
      {" · "}
      {commit.url
        ? <a href={commit.url} target="_blank" rel="noreferrer" className="text-content-link underline underline-offset-2" title={commit.message || commit.revision}>{t("problems.commit")} {sha}</a>
        : <span title={commit.message || commit.revision}>{t("problems.commit")} {sha}</span>}
    </span>
  );
}

function who(change: NonNullable<ProblemRow["change"]>): string | undefined {
  return change.user || change.manager || undefined;
}

/**
 * A line cut short where it doesn't fit, with its whole text in a tooltip
 * while the pointer or the keyboard's focus is on it, and only while it
 * is cut. "Show all" after it shows it whole, wrapped, for the keyboard
 * and for touch, which has no hover; "Show less" puts it back on one line.
 * A screen reader reads the whole text from the page either way.
 */
function CutLine({ text, after, children }: { text: string; after?: ReactNode; children: ReactNode }) {
  const lineRef = useRef<HTMLSpanElement>(null);
  const lineId = useId();
  const [cut, setCut] = useState(false);
  const [whole, setWhole] = useState(false);
  const measure = useCallback(() => {
    const line = lineRef.current;
    setCut(!!line && line.scrollWidth > line.clientWidth + 1);
  }, []);
  useLayoutEffect(() => {
    const line = lineRef.current;
    if (!line || whole) return;
    measure();
    const resized = new ResizeObserver(measure);
    resized.observe(line);
    return () => resized.disconnect();
  }, [measure, whole, text]);
  return (
    // Its commit stays out of the part that is cut, so its link is never hidden.
    <div className={cn("min-w-0", !whole && "@3xl:flex @3xl:flex-1 @3xl:items-baseline")}>
      <Tooltip
        content={text}
        disabled={!cut || whole}
        describes={false}
        placement="bottom"
        maxWidth={560}
        className={whole ? "inline" : "min-w-0 max-w-full @3xl:flex-initial"}
        onPointerEnter={measure}
        onFocus={measure}
      >
        {/* Room inside the cut for the focus ring of the link in it. */}
        <span ref={lineRef} id={lineId} className={cn("min-w-0", !whole && "@3xl:-m-1 @3xl:truncate @3xl:p-1")}>{children}</span>
      </Tooltip>
      {after && <span className={cn(!whole && "@3xl:shrink-0 @3xl:whitespace-pre")}>{after}</span>}
      {(cut || whole) && (
        <button
          type="button"
          className="-my-1 ml-2 shrink-0 py-1 text-content-link hover:underline"
          aria-expanded={whole}
          aria-controls={lineId}
          onClick={() => setWhole(!whole)}
        >
          {whole ? t("problems.lineShort") : t("problems.lineWhole")}
        </button>
      )}
    </div>
  );
}

/** The change before it began, as words: "Changed before this began: Deployment/web SMTP_HOST … · by kubectl, 5m ago". */
function changeText(change: NonNullable<ProblemRow["change"]>): string {
  const by = who(change);
  return [
    `${t("problems.changeBefore")} ${change.kind}/${change.name} ${changeSummary(change)}`,
    by ? t("problems.changeWhoWhen", { who: by, age: changeAge(change) }) : t("problems.changeWhen", { age: changeAge(change) }),
  ].join(" · ");
}

export const ProblemEvidence = memo(function ProblemEvidence({ row, showAlertsLink = true, oneLine = false, rest }: {
  row: Pick<ProblemRow, "namespace" | "change" | "also" | "alerts" | "cluster">;
  /** Off where the alerts link is a button already. */
  showAlertsLink?: boolean;
  /** The change on one line where the page has room, its whole text in a tooltip (the detail page's banner). */
  oneLine?: boolean;
  /**
   * The Services, the other problems and the alerts behind a line that
   * names them, which opens them (the detail page's banner).
   */
  rest?: { open: boolean; onToggle: (open: boolean) => void };
}) {
  const { change, namespace } = row;
  const restId = useId();
  // Another cluster's problem links to its own cluster's objects; its commit is looked up there, so not here.
  const current = useAppStore((s) => s.currentContext);
  const elsewhere = isOtherCluster(row, current) ? row.cluster : undefined;
  const scoped = useScopedHref();
  const services = (row.also ?? []).filter((a) => a.object?.kind === "Service");
  const others = (row.also ?? []).filter((a) => !a.object);
  const alerts = row.alerts ?? [];
  const changeTarget = change && change.action !== "deleted"
    ? helmChangeHref(change) ?? hrefFor({ kind: change.kind, namespace: change.namespace, name: change.name }, { tab: "history" })
    : undefined;
  const changeHref = changeTarget && scoped(withCluster(changeTarget, elsewhere));
  const by = change ? who(change) : undefined;
  const commit = useChangeCommit(elsewhere ? undefined : change);
  if (!change && services.length === 0 && others.length === 0 && alerts.length === 0) return null;

  const changeWords = change && (
    <>
      {t("problems.changeBefore")}{" "}
      {changeHref
        ? <Link to={changeHref} className="font-mono text-content-link hover:underline">{change.kind}/{change.name}</Link>
        : <span className="font-mono">{change.kind}/{change.name}</span>}
      {" "}{changeSummary(change)}
      <span className="text-content-tertiary">
        {" · "}<LiveAge date={change.until ?? change.time}>{() => (by ? t("problems.changeWhoWhen", { who: by, age: changeAge(change) }) : t("problems.changeWhen", { age: changeAge(change) }))}</LiveAge>
      </span>
    </>
  );
  const changeItem = change && (
    <li className="flex gap-1.5">
      <History className="mt-0.5 size-3.5 shrink-0 text-content-tertiary" aria-hidden />
      {oneLine ? (
        <CutLine text={changeText(change)} after={commit && <CommitLink commit={commit} />}>{changeWords}</CutLine>
      ) : (
        <span className="min-w-0">
          {changeWords}
          {commit && <CommitLink commit={commit} />}
        </span>
      )}
    </li>
  );

  const serviceItems = services.map((s) => {
    const name = s.object?.name ?? "";
    const target = hrefFor({ kind: "Service", namespace, name });
    const href = target && scoped(withCluster(target, elsewhere));
    const label = t("problems.serviceName", { name });
    return (
      <li key={`svc/${name}`} className="flex gap-1.5">
        <Unplug className="mt-0.5 size-3.5 shrink-0 text-status-error" aria-hidden />
        <span className="min-w-0">
          <Trans
            k="problems.serviceNoEndpoints"
            values={{ service: href ? <Link to={href} className="font-mono text-content-link hover:underline">{label}</Link> : <span className="font-mono">{label}</span> }}
          />
        </span>
      </li>
    );
  });
  const otherList = others.map((o) => problemCountLabel(o.summary, o.count)).join(", ");
  const alertItems = alerts.map((a) => (
    <li key={`alert/${a.name}`} className="flex gap-1.5">
      <BellRing className={cn("mt-0.5 size-3.5 shrink-0", TONE_TEXT[a.tone])} aria-hidden />
      <span className="min-w-0">
        {showAlertsLink
          ? <Link to={ALERTS_HREF} className="font-medium text-content hover:underline">{t("podProblem.short.AlertFiring", { alert: a.name, resource: "" })}</Link>
          : <span className="font-medium text-content">{t("podProblem.short.AlertFiring", { alert: a.name, resource: "" })}</span>}
        {a.since && <span className="text-content-tertiary"> · <LiveAge date={a.since}>{() => t("overview.forDuration", { duration: formatAge(a.since!) })}</LiveAge></span>}
        {a.summary && <span> · {a.summary}</span>}
      </span>
    </li>
  ));

  if (!rest) {
    return (
      <ul className="space-y-1 text-xs text-content-secondary">
        {changeItem}
        {serviceItems}
        {others.length > 0 && <li className="pl-5">{t("problemBanner.alsoAffected", { list: otherList })}</li>}
        {alertItems}
      </ul>
    );
  }

  // The rest, named on the line that opens it: "Also: Service web has no ready endpoints · Alert X firing".
  const named = [
    ...services.map((s) => t("problemBanner.noEndpoints", { service: t("problems.serviceName", { name: s.object?.name ?? "" }) })),
    ...(others.length > 0 ? [otherList] : []),
    ...alerts.map((a) => t("podProblem.short.AlertFiring", { alert: a.name, resource: "" })),
  ];
  return (
    <div className="space-y-1 text-xs text-content-secondary">
      {changeItem && <ul>{changeItem}</ul>}
      {named.length > 0 && (
        <>
          <button
            type="button"
            className="flex min-h-6 w-full min-w-0 items-center gap-1.5 rounded text-left hover:text-content"
            aria-expanded={rest.open}
            aria-controls={rest.open ? restId : undefined}
            onClick={() => rest.onToggle(!rest.open)}
          >
            <ChevronRight className={cn("size-3.5 shrink-0 text-content-tertiary transition-transform motion-reduce:transition-none", rest.open && "rotate-90")} aria-hidden />
            <span className={cn("min-w-0", !rest.open && "truncate")}>{t("problemBanner.alsoAffected", { list: named.join(" · ") })}</span>
          </button>
          {rest.open && (
            <ul id={restId} className="space-y-1 pl-5">
              {serviceItems}
              {others.length > 0 && <li className="pl-5">{otherList}</li>}
              {alertItems}
            </ul>
          )}
        </>
      )}
    </div>
  );
});
