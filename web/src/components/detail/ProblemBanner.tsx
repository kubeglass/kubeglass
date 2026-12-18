// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What is wrong with the object on a detail page, in plain words, with the
 * cluster's own message, the last lines its container logged, the change
 * that came before it, and the next place to look. It shows the server's
 * row for the object (internal/problems), so the page says what the
 * Overview says; a pod of a workload shows its own problem with what its
 * workload's row knows.
 *
 * On the Overview tab it keeps to what says what is wrong, so the tabs
 * and the start of the Overview stay on the first screen: the problem
 * with its fixes on one line, the last three lines before it stopped (the
 * rest behind "Show more lines"), the change before it on one line, and
 * the Services and alerts it affects behind a line that names them. What
 * someone opens stays open on the next page (useRememberedOpen). The other
 * tabs get one line (the problem, the line that says why, the likeliest
 * fix) with the rest behind Details, so the editor, the shell and the
 * events keep their room.
 */
import { AlertTriangle, ChevronDown, CircleAlert } from "lucide-react";
import { type FocusEvent, memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { workloadLogPods } from "@/components/logs/WorkloadLogs";
import { FixActions, type FixSubject } from "@/components/problems/FixActions";
import { ALERTS_HREF, FEW_LOG_LINES, isNoiseMessage, LogTail, ProblemEvidence } from "@/components/problems/ProblemEvidence";
import { lastRunTarget, lastRunTip } from "@/components/problems/ProblemItem";
import { Tooltip } from "@/components/ui";
import { type ProblemRow, useProblems } from "@/hooks/cluster/useProblems";
import { usePods } from "@/hooks/kube-query";
import { LAST_RUN_EXPLAINS, type LastRunTarget, reasonLine, useLastRunLog } from "@/hooks/observability/useLastRunLog";
import { useRememberedOpen } from "@/hooks/ui/useRememberedOpen";
import { t } from "@/i18n";
import { objectHref } from "@/kinds/paths";
import { ALERT_FIRING, needsAttention, problemCountLabel, problemExplanation } from "@/kinds/status";
import type { KindDef, Summary } from "@/kinds/types";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { withoutLeadingTime } from "@/lib/log-utils";
import { isSidecarIn, problemContainerName } from "@/lib/pod-containers";
import { podOwner } from "@/lib/problems";
import { cn } from "@/lib/utils";

/** Problems the last run's logs explain. */
const PREVIOUS_LOGS = new Set(["CrashLoop", "OOMKilled"]);
/** Problems the logs help with; for the rest (image pulls, scheduling) the events say why. */
const LOGS_HELP = new Set(["CrashLoop", "OOMKilled", "InitFailing", "NotReady", "Failed", "JobFailed", "StuckStarting"]);

/** Whether the banner's log shows its twelve lines, not three, and its rest is open: remembered once opened. */
const MORE_LINES_KEY = "kg.problemBanner.moreLines";
const REST_KEY = "kg.problemBanner.rest";

interface PodLike {
  metadata?: { name?: string; labels?: Record<string, string>; ownerReferences?: { kind?: string; name?: string; controller?: boolean }[] };
  status?: { containerStatuses?: { name?: string; state?: { running?: unknown }; lastState?: { terminated?: unknown } }[] };
}

/**
 * Whether the last run's logs are the previous container's (kubectl logs -p):
 * only once the container runs again. While it waits to restart, the current
 * logs are the last run's, and -p finds nothing.
 */
function lastRunIsPrevious(pod: PodLike | undefined, container: string | undefined): boolean {
  const cs = pod?.status?.containerStatuses?.find((c) => c.name === container);
  return !!cs?.state?.running && !!cs.lastState?.terminated;
}

/** The image of the container with the problem: a pod's, or a workload's pod template's. */
function problemImage(resource: unknown, container: string | undefined): string | undefined {
  const r = resource as { spec?: { containers?: { name: string; image?: string }[]; template?: { spec?: { containers?: { name: string; image?: string }[] } } } } | undefined;
  const containers = r?.spec?.containers ?? r?.spec?.template?.spec?.containers ?? [];
  return (containers.find((c) => c.name === container) ?? (containers.length === 1 ? containers[0] : undefined))?.image;
}

/**
 * The one line that says why, for the strip: the log's, else the cluster's
 * message (both in its own words, set as code), else the explanation.
 */
export function whyLine(lines: readonly string[] | undefined, message: string | undefined, explanation: string): { text: string; quoted: boolean } {
  if (lines && lines.length > 0) return { text: withoutLeadingTime(lines[reasonLine(lines)] ?? "").trim(), quoted: true };
  const first = (message ?? "").split("\n")[0]?.trim();
  return first ? { text: first, quoted: true } : { text: explanation, quoted: false };
}

export const ProblemBanner = memo(function ProblemBanner({ kindDef, namespace, name, resource, summary, showLogTail = true, compact = false }: {
  kindDef: KindDef | undefined;
  namespace: string;
  name: string;
  resource: unknown;
  summary: Summary | null | undefined;
  /** Off on the Logs tab, which shows the logs itself. */
  showLogTail?: boolean;
  /** One line with the rest behind Details: every tab but the Overview. */
  compact?: boolean;
}) {
  const isPod = kindDef?.kind === "Pod";
  const registry = useKindRegistry();
  const { data } = useProblems(namespace);
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const [moreLines, setMoreLines] = useRememberedOpen(MORE_LINES_KEY);
  const [restOpen, setRestOpen] = useRememberedOpen(REST_KEY);
  // The page around the banner while the focus is in it. A fix that worked
  // (Revert change) takes the banner and its focused button away, and the
  // focus would fall to the body: it goes to the page's heading instead.
  const focusedIn = useRef<HTMLElement | null>(null);
  const focusProps = {
    onFocus: (e: FocusEvent<HTMLElement>) => { focusedIn.current = e.currentTarget.parentElement; },
    onBlur: (e: FocusEvent<HTMLElement>) => { if (!e.currentTarget.contains(e.relatedTarget)) focusedIn.current = null; },
  };
  const rest = useMemo(() => ({ open: restOpen, onToggle: setRestOpen }), [restOpen, setRestOpen]);
  // The object's own row, or for a pod its workload's, or the row for it
  // and others alike: that one names one of them and is about them all,
  // so it adds what it knows (the change before their problem) as a
  // workload's row does.
  const { row, ownerRow } = useMemo(() => {
    const rows = data?.data ?? [];
    const own = rows.find((r) => !r.alike && r.kind === kindDef?.kind && r.name === name && (r.namespace ?? "") === namespace);
    const fold = own ? undefined : rows.find((r) => r.alike && r.kind === kindDef?.kind && (r.namespace ?? "") === namespace && (r.name === name || r.alike.names.includes(name)));
    if (fold) return { row: undefined, ownerRow: { ...fold, name, count: 1, alike: undefined } };
    if (own || !isPod) return { row: own, ownerRow: undefined };
    const owner = podOwner(resource as Parameters<typeof podOwner>[0]);
    const ownerRow = owner.kind === "Pod" ? undefined : rows.find((r) => r.kind === owner.kind && r.name === owner.name && (r.namespace ?? "") === namespace);
    return { row: undefined, ownerRow };
  }, [data, kindDef, name, namespace, isPod, resource]);

  // A pod speaks for itself; its workload's row adds what it knows.
  const headline: Pick<ProblemRow, "summary" | "count"> | undefined = useMemo(
    () => row ?? (summary?.problem && needsAttention(summary) ? { summary, count: 1 } : undefined),
    [row, summary],
  );
  const evidence = row ?? ownerRow;
  const code = headline?.summary.problem ?? "";
  // A workload's logs are its pods': Logs only while one that has run is there.
  // Its row doesn't say (a Job's JobFailed names at most its newest failed pod), so its pods are asked.
  const askPods = !isPod && LOGS_HELP.has(code) && !!kindDef?.features.logs;
  const { data: pods } = usePods(namespace, { enabled: askPods });
  const logPods = askPods && pods && kindDef ? workloadLogPods(pods, kindDef.kind, name) : undefined;
  const noLogs = logPods?.names.length === 0;
  // Gone only when it owns none: a pod that failed in its init container is there without logs.
  const podsGone = logPods?.owned === 0;

  const logTarget: LastRunTarget | undefined = useMemo(() => {
    if (!headline || !LAST_RUN_EXPLAINS.has(code)) return undefined;
    if (isPod) return { namespace, pod: name, container: headline.summary.container, previous: lastRunIsPrevious(resource as PodLike, headline.summary.container) };
    return row ? lastRunTarget(row) : undefined;
  }, [headline, code, isPod, namespace, name, resource, row]);
  const { data: lines, isPending: linesPending } = useLastRunLog(logTarget, showLogTail);

  const fixSubject: FixSubject | undefined = useMemo(() => headline && kindDef && {
    kind: kindDef.kind,
    group: kindDef.group,
    namespace,
    name,
    summary: headline.summary,
    owner: isPod ? podOwner(resource as Parameters<typeof podOwner>[0]) : undefined,
    change: evidence?.change,
    revision: Number((resource as { metadata?: { annotations?: Record<string, string> } } | undefined)?.metadata?.annotations?.["deployment.kubernetes.io/revision"]) || undefined,
    from: evidence?.from,
    image: problemImage(resource, headline.summary.container),
  }, [headline, kindDef, namespace, name, isPod, resource, evidence]);

  // Gone with the focus in it: the heading takes it, unless something else did.
  useEffect(() => {
    const page = focusedIn.current;
    if (headline || !page) return;
    focusedIn.current = null;
    const now = document.activeElement;
    if (now && now !== document.body && now.isConnected) return;
    page.querySelector<HTMLElement>("h1")?.focus();
  }, [headline]);

  if (!headline || !kindDef) return null;
  const isError = headline.summary.tone === "error";
  const Icon = isError ? CircleAlert : AlertTriangle;
  const previous = isPod && PREVIOUS_LOGS.has(code) && lastRunIsPrevious(resource as PodLike, headline.summary.container);
  const logsQuery: Record<string, string> = { tab: "logs" };
  if (isPod && headline.summary.container) logsQuery.container = headline.summary.container;
  if (previous) logsQuery.previous = "1";
  const here = (query: Record<string, string>) => `${objectHref(kindDef, namespace, name)}?${new URLSearchParams(query)}`;
  // A workload's last run is one pod's: that pod's Logs tab, on the container
  // and the run that ended. The workload's own tab merges its pods' current runs.
  const podKind = !isPod && logTarget ? registry.resolve("pods") : undefined;
  const runQuery: Record<string, string> = { tab: "logs" };
  if (logTarget?.container) runQuery.container = logTarget.container;
  if (logTarget?.previous) runQuery.previous = "1";
  const logsHref = podKind && logTarget ? `${objectHref(podKind, namespace, logTarget.pod)}?${new URLSearchParams(runQuery)}` : here(logsQuery);
  const explanation = podsGone && code === "JobFailed" ? t("problemBanner.jobPodsGone") : problemExplanation(headline.summary);
  const message = isNoiseMessage(code, headline.summary.message) ? undefined : headline.summary.message;
  const title = problemCountLabel(headline.summary, headline.count);
  // The excerpt keeps its room while it loads, so the page doesn't move when it arrives.
  const tailLoading = showLogTail && !!logTarget && linesPending;

  // The Overview's banner shows three lines and the rest a click away; Details on the other tabs, all of it.
  const few = compact ? undefined : FEW_LOG_LINES;
  const explained = (explanation || message) && (
    <div className="space-y-1">
      {explanation && <p className="text-sm text-content-secondary">{explanation}</p>}
      {message && (
        <p className={code === ALERT_FIRING ? "text-sm text-content-secondary" : "break-words font-mono text-xs text-content-tertiary"}>{message}</p>
      )}
    </div>
  );
  // What backs it up: the last lines it logged, the change before it, what else it affects.
  const evidenceParts = (
    <>
      {tailLoading && (
        <div className="space-y-1" aria-hidden>
          <div className="h-4 w-40 rounded bg-surface-inset" />
          <div className={cn("rounded-md border border-border bg-surface-inset motion-safe:animate-pulse", few && !moreLines ? "h-19" : "h-40")} />
        </div>
      )}
      {showLogTail && lines && <LogTail lines={lines} few={few} open={moreLines} onToggle={setMoreLines} />}
      {evidence && <ProblemEvidence row={evidence} showAlertsLink={code !== ALERT_FIRING} oneLine={!compact} rest={compact ? undefined : rest} />}
    </>
  );

  const links = (
    <>
      {LOGS_HELP.has(code) && kindDef.features.logs && showLogTail && !noLogs && (podKind && logTarget ? (
        <Tooltip content={lastRunTip(logTarget)}>
          <Link to={logsHref} className="kg-btn px-2.5 py-1 text-xs">{t("problemBanner.previousLogs")}</Link>
        </Tooltip>
      ) : (
        <Link to={logsHref} className="kg-btn px-2.5 py-1 text-xs">
          {PREVIOUS_LOGS.has(code) ? t("problemBanner.previousLogs") : t("problemBanner.logs")}
        </Link>
      ))}
      {code === ALERT_FIRING && (
        <Link to={ALERTS_HREF} className="kg-btn px-2.5 py-1 text-xs">
          {t("problemBanner.alerts")}
        </Link>
      )}
      <Link to={here({ tab: "events" })} className="kg-btn px-2.5 py-1 text-xs">
        {t("problemBanner.events")}
      </Link>
    </>
  );

  const border = isError ? "border-l-status-error" : "border-l-status-warning";

  if (compact) {
    const why = whyLine(showLogTail ? lines : undefined, message, explanation);
    return (
      <section className={cn("kg-card-flat border-l-4 px-3 py-1", border)} aria-label={t("problemBanner.label")} {...focusProps}>
        {/* When the fix and the details button would leave the reason only a word, they go under it. */}
        <div className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-1">
          <span className={cn("size-2 shrink-0 rounded-full", isError ? "bg-status-error" : "bg-status-warning")} aria-hidden />
          <p className="min-w-0 flex-1 basis-48 truncate text-sm" title={why.text ? `${title}: ${why.text}` : title}>
            <span className="font-semibold text-content">{title}</span>
            {headline.summary.container && <span className="text-content-tertiary"> · {problemContainerName(resource, headline.summary.container)}</span>}
            {why.text && <span className={cn("text-content-secondary", why.quoted && "font-mono text-xs")}> · {why.text}</span>}
          </p>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {fixSubject && <FixActions subject={fixSubject} max={1} commands />}
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              aria-controls={expanded ? detailsId : undefined}
              aria-label={t("problemBanner.detailsOf", { problem: title })}
              className="kg-btn shrink-0 gap-1 px-2 py-1 text-xs"
            >
              <span className="hidden @md:inline">{t("problemBanner.details")}</span>
              <ChevronDown className={cn("size-3.5 transition-transform motion-reduce:transition-none", expanded && "rotate-180")} aria-hidden />
            </button>
          </div>
        </div>
        {expanded && (
          <div id={detailsId} className="space-y-2 pb-2 pl-4 pt-1">
            {explained}
            {evidenceParts}
            <div className="flex flex-wrap gap-1.5">{links}</div>
          </div>
        )}
      </section>
    );
  }

  return (
    <section className={cn("kg-card-flat flex gap-3 border-l-4 px-4 py-3", border)} aria-label={t("problemBanner.label")} {...focusProps}>
      <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", isError ? "text-status-error" : "text-status-warning")} aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-2">
        <div className="space-y-1">
          {/* The fixes beside the problem while they fit, else under it, so the text
              below has the banner's whole width and takes fewer lines. */}
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
            <p className="min-w-0 pt-0.5 text-sm font-semibold text-content">
              {title}
              {headline.summary.container && (
                <span className="ml-2 font-normal text-content-tertiary">{t(isSidecarIn(resource, headline.summary.container) ? "problemBanner.sidecar" : "problemBanner.container", { name: headline.summary.container })}</span>
              )}
            </p>
            <div className="flex min-w-0 flex-wrap items-start gap-1.5">
              {fixSubject && <FixActions subject={fixSubject} commands />}
              {links}
            </div>
          </div>
          {explained}
        </div>
        {evidenceParts}
      </div>
    </section>
  );
});
