// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * One row of what needs attention, from the server's problems: the object,
 * the problem in words, what it means, the last thing its container logged,
 * the cluster's message, what else is known (the change before it, the
 * Services it breaks, its alerts), and links to the logs and events.
 */
import { ScrollText } from "lucide-react";
import { Fragment, memo, useCallback, useId, useState } from "react";
import { Link } from "react-router";

import { ClusterTag } from "@/components/cluster/ClusterTag";
import { FixActions } from "@/components/problems/FixActions";
import { ALERTS_HREF, isNoiseMessage, LogReason, ProblemEvidence } from "@/components/problems/ProblemEvidence";
import { LiveAge } from "@/components/shared/AgeText";
import { Tooltip } from "@/components/ui";
import type { AlertRow, ProblemRow } from "@/hooks/cluster/useProblems";
import { LAST_RUN_EXPLAINS, type LastRunTarget, useLastRunLog } from "@/hooks/observability/useLastRunLog";
import { useScopedHref } from "@/hooks/ui/useScopedHref";
import { t, Trans } from "@/i18n";
import { listHref, objectHref } from "@/kinds/paths";
import { ALERT_FIRING, problemCountLabel, problemExplanation, problemLabel, TONE_DOT, TONE_TEXT } from "@/kinds/status";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { listSeparator } from "@/lib/kinds-text";
import { isOtherCluster, withCluster } from "@/lib/list-clusters";
import { cn, formatAge, resourceDetailHref } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

/** Problems the logs explain; for the rest (image pulls, scheduling) the events say why. */
const LOGS_HELP = new Set(["CrashLoop", "OOMKilled", "InitFailing", "NotReady", "Failed", "JobFailed", "StuckStarting"]);

/**
 * A React key for a problem row: one row per object, and an alert's object
 * may be gone (no UID); a row for several alike objects is what they share.
 */
export const problemKey = (p: ProblemRow) => `${p.kind}/${p.namespace ?? ""}/${p.alike ? `~${p.alike.key}` : p.name}`;

/** The fix a row for several alike objects offers: the change before their problem is theirs. */
const REVERT_ONLY = ["revert"] as const;

/** How many alike objects a row names before "and N more". */
const ALIKE_NAMED = 3;

/** What a row is called: its object, or for several alike ones how many and their problem ("600 pods can't be scheduled"). */
export function problemTitle(p: ProblemRow): string {
  return p.alike ? problemCountLabel(p.summary, p.count) : p.name;
}

/**
 * The list of exactly a row's alike objects (the first 1,000 the server
 * names): their kind's list in their namespace, by the fold's key, which
 * the list finds in Needs attention. By the problem's words it also showed
 * other pods with that problem; by their names it was an address of 8 to
 * 46 KB, which a proxy refuses on a reload or in a new tab.
 */
export function useAlikeHref(): (p: ProblemRow) => string {
  const registry = useKindRegistry();
  return useCallback((p: ProblemRow) => {
    const kind = registry.resolve(p.group ? `${p.resource}.${p.group}` : p.resource) ?? registry.forObject(p.group ? `${p.group}/${p.version}` : p.version, p.kind);
    return listHref(kind ?? p.resource, p.alike ? { ns: p.namespace, fold: p.alike.key } : { ns: p.namespace, q: (problemLabel(p.summary) || p.summary.state).toLowerCase() });
  }, [registry]);
}

export type ProblemHref = (p: ProblemRow, tab?: string) => string;

/** The address of a problem row's object, or of one of its tabs. */
export function useProblemHref(): ProblemHref {
  const registry = useKindRegistry();
  return useCallback((p: ProblemRow, tab?: string) => {
    const kind = registry.resolve(p.group ? `${p.resource}.${p.group}` : p.resource) ?? registry.forObject(p.group ? `${p.group}/${p.version}` : p.version, p.kind);
    return kind ? objectHref(kind, p.namespace, p.name, tab ? { tab } : undefined) : resourceDetailHref(p.kind, p.namespace, p.name);
  }, [registry]);
}

/**
 * The pod whose last run says why a row's problem happens: the row's own
 * pod, or the one its summary is from, or for a failed Job the failed pod
 * the server names. A container that waits to restart (CrashLoopBackOff)
 * still holds its last run, and so does one of a failed pod, which won't
 * run again; one that runs again has it as the previous container's.
 */
export function lastRunTarget(p: ProblemRow): LastRunTarget | undefined {
  const { summary } = p;
  if (!summary.problem || !LAST_RUN_EXPLAINS.has(summary.problem) || !p.namespace) return undefined;
  const pod = p.kind === "Pod" ? p.name : p.from?.kind === "Pod" ? p.from.name : undefined;
  if (!pod) return p.lastRun && { namespace: p.namespace, pod: p.lastRun.pod, container: p.lastRun.container, previous: false, cluster: p.cluster };
  const ended = summary.state === "CrashLoopBackOff" || summary.state === "OOMKilled" || summary.problem === "Failed";
  return { namespace: p.namespace, pod, container: summary.container, previous: !ended, cluster: p.cluster };
}

/**
 * Where a row's Logs button goes, and the run it opens: the run that says
 * why (lastRunTarget), on its pod's Logs tab with that container and, once
 * the container runs again, the run before (?previous=1). A workload's
 * merged logs show its current runs, not the one that crashed. Without
 * such a run, the object's own Logs tab.
 */
export function problemLogsLink(p: ProblemRow, href: ProblemHref): { to: string; run?: LastRunTarget } {
  const run = lastRunTarget(p);
  if (!run) return { to: href(p, "logs") };
  const pod: ProblemRow = { ...p, group: "", version: "v1", resource: "pods", kind: "Pod", name: run.pod, alike: undefined };
  const to = href(pod, "logs");
  const q = new URLSearchParams();
  if (run.container) q.set("container", run.container);
  if (run.previous) q.set("previous", "1");
  const extra = q.toString();
  return { to: extra ? `${to}${to.includes("?") ? "&" : "?"}${extra}` : to, run };
}

/** What a Logs button that opens a run's pod says on hover: which pod and container. */
export function lastRunTip(run: LastRunTarget): string {
  return run.container ? t("problemBanner.lastRunTip", { pod: run.pod, container: run.container }) : t("problemBanner.lastRunTipPod", { pod: run.pod });
}

export const ProblemItem = memo(function ProblemItem({ p, href, showNamespace = true, showLog = false, explain = true }: {
  p: ProblemRow;
  href: ProblemHref;
  /** Off where the page is about one namespace already. */
  showNamespace?: boolean;
  /** Fetch and show the line of the last run's log that says why. */
  showLog?: boolean;
  /**
   * Say what the problem means in general. A list says it once per kind of
   * problem (problemsToExplain); on the other rows the label opens it.
   */
  explain?: boolean;
}) {
  const { summary } = p;
  // A node that isn't ready explains this row better than what its problem means in general.
  const nodeCause = p.nodeNotReady ? t("overview.nodeNotReadyCause", { node: p.nodeNotReady }) : "";
  const explanation = nodeCause || problemExplanation(summary);
  // On a row that doesn't say it, the label opens it: a tooltip on hover
  // and keyboard focus, and under the label on a tap or a press.
  const [shown, setShown] = useState(false);
  const explanationId = useId();
  const label = p.alike ? problemCountLabel(summary, p.count) : problemLabel(summary) || summary.state;
  const { data: lines } = useLastRunLog(lastRunTarget(p), showLog);
  const message = isNoiseMessage(summary.problem, summary.message) ? undefined : summary.message;
  // A problem of another cluster opens there (the app switches first); its fixes are made there too.
  const current = useAppStore((s) => s.currentContext);
  const elsewhere = isOtherCluster(p, current) ? p.cluster : undefined;
  // Real addresses with the cluster and namespace, so they open in a new tab too.
  const scoped = useScopedHref();
  const link = (tab?: string) => scoped(withCluster(href(p, tab), elsewhere));
  const logs = problemLogsLink(p, href);
  const alikeHref = useAlikeHref();
  const named = p.alike?.names.slice(0, ALIKE_NAMED) ?? [];
  const unnamed = p.count - named.length;
  return (
    // The buttons go under the text on a narrow row (a phone, the Overview's
    // column at 1024 px), and where beside it they'd leave the text less than
    // 24rem: four of them took all but 190 px of a project's row at 1280 px.
    // The dot is out of the line, so buttons under the text start where it does.
    <li className="@container relative flex flex-wrap gap-x-3 gap-y-2 py-3 pr-4 pl-9">
      <span className={cn("absolute top-4.5 left-4 size-2 rounded-full", TONE_DOT[summary.tone])} aria-hidden />
      <div className="min-w-0 flex-1 basis-full space-y-1.5 @xl:min-w-96 @xl:basis-0">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          {p.cluster && <ClusterTag pill name={p.cluster} className="max-w-[12rem] self-center" />}
          {!p.alike && <Link to={link()} className="truncate font-mono text-[0.8125rem] font-medium text-content hover:underline">{p.name}</Link>}
          {explain || !explanation || nodeCause ? (
            <span className={cn("text-[0.8125rem] font-medium", TONE_TEXT[summary.tone])}>{label}</span>
          ) : (
            <Tooltip content={explanation} disabled={shown} maxWidth={320}>
              <button
                type="button"
                aria-expanded={shown}
                aria-controls={shown ? explanationId : undefined}
                onClick={() => setShown((v) => !v)}
                className={cn(
                  "rounded text-[0.8125rem] font-medium underline decoration-dotted underline-offset-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus",
                  TONE_TEXT[summary.tone],
                )}
              >
                {label}
              </button>
            </Tooltip>
          )}
          <span className="text-xs text-content-tertiary">
            {[p.kind, showNamespace ? p.namespace : undefined].filter(Boolean).join(" · ")}
            {p.count > 1 && !p.alike && ` · ${t("overview.affected", { count: p.count })}`}
            {summary.since && <LiveAge date={summary.since}>{() => ` · ${t("overview.forDuration", { duration: formatAge(summary.since!) })}`}</LiveAge>}
          </span>
        </div>
        {/* What this object says first; what the problem means in general after. */}
        {lines && <LogReason lines={lines} />}
        {/* An alert's summary is written for people; the cluster's messages are machine text. */}
        {message && summary.problem === ALERT_FIRING && <p className="text-[0.8125rem] leading-relaxed text-content-secondary">{message}</p>}
        {message && summary.problem !== ALERT_FIRING && (
          <p className="line-clamp-2 wrap-anywhere font-mono text-xs text-content-tertiary" title={message}>
            {summary.container ? `${summary.container}: ` : ""}{message}
          </p>
        )}
        {p.alike && (
          // The first few by name, each to its page; the rest are in their list.
          <p className="wrap-anywhere text-xs text-content-secondary">
            {unnamed > 0
              ? <Trans k="overview.alikeNamed" params={{ count: unnamed }} values={{ names: <AlikeNames names={named} link={(name) => scoped(withCluster(href({ ...p, name }), elsewhere))} /> }} />
              : <AlikeNames names={named} link={(name) => scoped(withCluster(href({ ...p, name }), elsewhere))} />}
          </p>
        )}
        <ProblemEvidence row={p} />
        {(explain || shown || nodeCause) && explanation && <p id={explanationId} className="text-[0.8125rem] leading-relaxed text-content-secondary">{explanation}</p>}
      </div>
      {/* Under the text, the buttons wrap within the row; beside it, they keep their width. */}
      <div className="flex max-w-full shrink-0 flex-wrap items-start gap-1">
        {/* A row for several alike objects opens their list, and reverts the change before their problem; one object's other fixes, logs and events are its page's. */}
        {!elsewhere && <FixActions subject={p} only={p.alike ? REVERT_ONLY : undefined} />}
        {p.alike && <Link to={scoped(withCluster(alikeHref(p), elsewhere))} className="kg-btn px-2 py-1 text-xs">{t("overview.alikeList")}</Link>}
        {!p.alike && summary.problem && LOGS_HELP.has(summary.problem) && (logs.run ? (
          <Tooltip content={lastRunTip(logs.run)}>
            <Link to={scoped(withCluster(logs.to, elsewhere))} className="kg-btn px-2 py-1 text-xs">
              <ScrollText className="size-3.5" aria-hidden />
              {t("problemBanner.previousLogs")}
            </Link>
          </Tooltip>
        ) : (
          <Link to={link("logs")} className="kg-btn px-2 py-1 text-xs">
            <ScrollText className="size-3.5" aria-hidden />
            {t("overview.actions.logs")}
          </Link>
        ))}
        {summary.problem === ALERT_FIRING && <Link to={ALERTS_HREF} className="kg-btn px-2 py-1 text-xs">{t("overview.actions.alerts")}</Link>}
        {!p.alike && <Link to={link("events")} className="kg-btn px-2 py-1 text-xs">{t("overview.actions.events")}</Link>}
      </div>
    </li>
  );
});

/** Names of a row's alike objects, each a link to its page, as a list's items are joined. */
function AlikeNames({ names, link }: { names: readonly string[]; link: (name: string) => string }) {
  const separator = listSeparator();
  return names.map((name, i) => (
    <Fragment key={name}>
      {i > 0 && separator}
      <Link to={link(name)} className="font-mono text-content-link hover:underline">{name}</Link>
    </Fragment>
  ));
}

/**
 * The rows of a list that say what their problem means: the first of each
 * kind of problem. On the others the label opens the same words.
 */
export function problemsToExplain(rows: readonly ProblemRow[], keyOf: (p: ProblemRow) => string): Set<string> {
  const seen = new Set<string>();
  const out = new Set<string>();
  for (const p of rows) {
    const kind = p.summary.problem || p.summary.state;
    if (seen.has(kind)) continue;
    seen.add(kind);
    out.add(keyOf(p));
  }
  return out;
}

/**
 * A firing alert that names no object (a quota, the API server, a whole
 * namespace), with its summary and a link to Monitoring › Alerts.
 */
export const AlertItem = memo(function AlertItem({ alert, showNamespace = true }: { alert: AlertRow; showNamespace?: boolean }) {
  return (
    <li className="@container relative flex flex-wrap gap-x-3 gap-y-2 py-3 pr-4 pl-9">
      <span className={cn("absolute top-4.5 left-4 size-2 rounded-full", TONE_DOT[alert.tone])} aria-hidden />
      <div className="min-w-0 flex-1 basis-full space-y-1 @xl:min-w-96 @xl:basis-0">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="truncate text-[0.8125rem] font-medium text-content">{alert.name}</span>
          <span className={cn("text-[0.8125rem] font-medium", TONE_TEXT[alert.tone])}>{t("overview.alertFiring")}</span>
          <span className="text-xs text-content-tertiary">
            {[alert.severity, showNamespace ? alert.namespace : undefined].filter(Boolean).join(" · ")}
            {alert.since && <LiveAge date={alert.since}>{() => ` · ${t("overview.forDuration", { duration: formatAge(alert.since!) })}`}</LiveAge>}
          </span>
        </div>
        {alert.summary && <p className="text-[0.8125rem] leading-relaxed text-content-secondary">{alert.summary}</p>}
      </div>
      <div className="flex max-w-full shrink-0 flex-wrap items-start gap-1">
        <Link to={ALERTS_HREF} className="kg-btn px-2 py-1 text-xs">{t("overview.actions.alerts")}</Link>
      </div>
    </li>
  );
});
