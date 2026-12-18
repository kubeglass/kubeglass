// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What the log viewer works out before it draws: the containers a set of
 * pods has, which run of each the logs show, the streams to open, the time
 * range, the filter, what a stream error means in words, and links that
 * open the logs at a time.
 */
import { classifyLogError, type LogLevel, type LogSource, type StreamLogEntry, type StreamProblem } from "@/hooks/observability/useLogStream";
import { t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { shellEscape } from "@/lib/kubectl";
import { formatBytes } from "@/lib/utils";

import { exactLogTime } from "./log-time";
import { WORKLOAD_LOG_KINDS } from "./workload-log-kinds";

/** The container choice that shows every container of the pods, merged by time. */
export const ALL_CONTAINERS = "*";

interface ContainerStatus {
  name: string;
  restartCount?: number;
  state?: { running?: unknown; waiting?: { reason?: string }; terminated?: { reason?: string; exitCode?: number; finishedAt?: string } };
  lastState?: { terminated?: { reason?: string; exitCode?: number; finishedAt?: string } };
}

/** The parts of a pod the viewer reads. */
export interface LogPod {
  metadata?: { name?: string; annotations?: Record<string, string> };
  spec?: { containers?: Array<{ name: string }>; initContainers?: Array<{ name: string }> };
  status?: { containerStatuses?: ContainerStatus[]; initContainerStatuses?: ContainerStatus[] };
}

/** How recently a container must have stopped for its run to be the one worth reading. */
const RECENT_STOP_MS = 15 * 60_000;

export interface ContainerRun {
  /** The run that stopped, if there is one. */
  stopped?: { reason?: string; exitCode?: number; finishedAt?: string };
  /** The current logs are the stopped run's: the container waits to restart, or has finished. */
  currentIsStopped: boolean;
  /** It waits to restart (as opposed to having finished). */
  waiting: boolean;
  /** A previous run exists and stopped recently, so it opens first. */
  preferPrevious: boolean;
}

/**
 * Which run of a container the logs show. While a container waits to
 * restart, its current logs are those of the run that stopped; once it runs
 * again, that run is the previous one (kubectl logs -p).
 */
export function containerRun(cs: ContainerStatus | undefined, now = Date.now()): ContainerRun {
  const none = { currentIsStopped: false, waiting: false, preferPrevious: false };
  if (!cs) return none;
  if (cs.state?.terminated) return { stopped: cs.state.terminated, currentIsStopped: true, waiting: false, preferPrevious: false };
  const last = cs.lastState?.terminated;
  if (cs.state?.waiting && last) return { stopped: last, currentIsStopped: true, waiting: true, preferPrevious: false };
  if (cs.state?.running && last) {
    const at = last.finishedAt ? Date.parse(last.finishedAt) : NaN;
    return { stopped: last, currentIsStopped: false, waiting: false, preferPrevious: !Number.isNaN(at) && now - at < RECENT_STOP_MS };
  }
  return none;
}

/** Why a run stopped, in words: "out of memory", or its exit code. */
export function stopReason(stopped: { reason?: string; exitCode?: number }): string {
  if (stopped.reason === "OOMKilled") return t("logViewer.run.oomKilled");
  if (stopped.reason === "Completed" || stopped.exitCode === 0) return t("logViewer.run.completed");
  return t("logViewer.run.exitCode", { code: stopped.exitCode ?? "?" });
}

/** The pods' containers, in the spec's order, then their init containers. */
export function podContainers(pods: readonly LogPod[]): { names: string[]; init: Set<string> } {
  const names: string[] = [];
  const init = new Set<string>();
  for (const pod of pods) {
    for (const c of pod.spec?.containers ?? []) if (!names.includes(c.name)) names.push(c.name);
  }
  for (const pod of pods) {
    for (const c of pod.spec?.initContainers ?? []) {
      if (names.includes(c.name)) continue;
      names.push(c.name);
      init.add(c.name);
    }
  }
  return { names, init };
}

/** The container kubectl logs picks: the kubectl.kubernetes.io/default-container annotation, else the first. */
export function defaultContainer(pod: LogPod | undefined): string | undefined {
  const named = pod?.metadata?.annotations?.["kubectl.kubernetes.io/default-container"];
  const containers = pod?.spec?.containers ?? [];
  return containers.find((c) => c.name === named)?.name ?? containers[0]?.name;
}

/** One container of one pod, and which run of it there is. */
export interface PodContainer {
  pod: string;
  container: string;
  run: ContainerRun;
}

/** Each chosen container of each pod with its run, for the streams and the notes about runs. */
export function podContainerRuns(pods: readonly LogPod[], containers: readonly string[], now = Date.now()): PodContainer[] {
  const out: PodContainer[] = [];
  for (const container of containers) {
    for (const pod of pods) {
      const name = pod.metadata?.name;
      if (!name) continue;
      const declared = [...(pod.spec?.containers ?? []), ...(pod.spec?.initContainers ?? [])].some((c) => c.name === container);
      if (!declared) continue;
      const statuses = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
      out.push({ pod: name, container, run: containerRun(statuses.find((s) => s.name === container), now) });
    }
  }
  return out;
}

/**
 * The streams to open. The current run: per container, the pods whose
 * container runs on one stream that follows new lines, and the ones that
 * stopped on one that reads what they wrote. The previous run: per
 * container, the pods that have one.
 */
export function logSources(runs: readonly PodContainer[], previous: boolean): LogSource[] {
  const sources: LogSource[] = [];
  const containers = [...new Set(runs.map((r) => r.container))];
  for (const container of containers) {
    const of = runs.filter((r) => r.container === container);
    if (previous) {
      const pods = of.filter((r) => r.run.stopped && !r.run.currentIsStopped).map((r) => r.pod);
      if (pods.length > 0) sources.push({ pods: pods.join(","), container, follow: false });
      continue;
    }
    const live = of.filter((r) => !r.run.currentIsStopped).map((r) => r.pod);
    const stopped = of.filter((r) => r.run.currentIsStopped).map((r) => r.pod);
    if (live.length > 0) sources.push({ pods: live.join(","), container, follow: true });
    if (stopped.length > 0) sources.push({ pods: stopped.join(","), container, follow: false });
  }
  return sources;
}

/**
 * The shortest tag that tells each pod apart: the random suffix for
 * Deployment pods ("xq2lm"), the ordinal for StatefulSets ("db-0").
 */
export function podTags(pods: readonly string[]): Map<string, string> {
  const tags = new Map<string, string>();
  const suffixes = pods.map((p) => p.slice(p.lastIndexOf("-") + 1));
  const unique = new Set(suffixes).size === pods.length && suffixes.every((sfx) => sfx.length >= 3);
  pods.forEach((p, i) => tags.set(p, unique ? suffixes[i]! : p));
  return tags;
}

// Time ranges

/** Line counts the viewer starts with; 0 is the whole log (the server sends at most 50,000 lines). */
export const TAIL_CHOICES = [100, 500, 1000, 5000, 0] as const;
export const DEFAULT_TAIL = 500;
/** What a whole log or a time range keeps: the most the server sends. */
export const ALL_LOG_LINES = 50_000;

/** "Last …" presets, in the order the keys 1 to 5 pick the first five. */
export const SINCE_PRESETS = [
  { value: "1m", ms: 60_000 },
  { value: "5m", ms: 5 * 60_000 },
  { value: "15m", ms: 15 * 60_000 },
  { value: "30m", ms: 30 * 60_000 },
  { value: "1h", ms: 3_600_000 },
  { value: "6h", ms: 6 * 3_600_000 },
  { value: "24h", ms: 24 * 3_600_000 },
] as const;

/** How much of the log the viewer reads. */
export type LogRange =
  /** The last N lines, 0 for all of them. */
  | { kind: "tail"; lines: number }
  /** The lines since a moment before the range was picked. */
  | { kind: "since"; preset: string; from: string }
  /** Around a time: from a few minutes before it, scrolled to it. */
  | { kind: "at"; time: string }
  /** Since a time a link gave. */
  | { kind: "from"; time: string };

/** How far before an "at" time the logs start. */
export const AT_LEAD_MS = 5 * 60_000;

/** The range for a "Last …" preset, counted from now. */
export function sinceRange(preset: string, now = Date.now()): LogRange {
  const p = SINCE_PRESETS.find((s) => s.value === preset) ?? SINCE_PRESETS[0];
  return { kind: "since", preset: p.value, from: new Date(now - p.ms).toISOString() };
}

/** The range a link asks for with ?at= or ?since=, if the time is valid. */
export function linkedRange(at: string | null | undefined, since: string | null | undefined): LogRange | undefined {
  if (at && !Number.isNaN(Date.parse(at))) return { kind: "at", time: new Date(at).toISOString() };
  if (since && !Number.isNaN(Date.parse(since))) return { kind: "from", time: new Date(since).toISOString() };
  return undefined;
}

/** What to ask the server for: lines of history, from when, and how many lines to keep. */
export function rangeQuery(range: LogRange): { tailLines: number; sinceTime?: string; maxLines: number } {
  switch (range.kind) {
    case "tail":
      return { tailLines: range.lines, maxLines: range.lines > 0 ? Math.max(range.lines * 2, 3_000) : ALL_LOG_LINES };
    case "since":
      return { tailLines: 0, sinceTime: range.from, maxLines: ALL_LOG_LINES };
    case "at":
      return { tailLines: 0, sinceTime: new Date(Date.parse(range.time) - AT_LEAD_MS).toISOString(), maxLines: ALL_LOG_LINES };
    case "from":
      return { tailLines: 0, sinceTime: range.time, maxLines: ALL_LOG_LINES };
  }
}

/** The range select's value for a range. */
export function rangeValue(range: LogRange): string {
  switch (range.kind) {
    case "tail": return `tail:${range.lines}`;
    case "since": return `since:${range.preset}`;
    case "at": return "at";
    case "from": return "from";
  }
}

// The view in the address

/**
 * What the address keeps of a log view, so a reload or a copied link opens
 * the same one: the container and run the reader chose, the range, the
 * filter and the level. Absent fields are the viewer's defaults.
 */
export interface LogView {
  /** A container, or ALL_CONTAINERS. */
  container?: string;
  /** The run the reader chose; absent until they choose. */
  run?: "current" | "previous";
  range?: LogRange;
  filter?: string;
  /** False when the filter marks its matches among every line instead of showing only them. */
  onlyMatching?: boolean;
  level?: LogLevel;
}

const VIEW_LEVELS: readonly LogLevel[] = ["ERROR", "WARN", "INFO", "DEBUG"];
/**
 * The address's parameters for a log view; the page's own (tab, ctx, ns) are
 * left alone. They belong to one object's logs: a page that shows another
 * object's drops them (clearLogView).
 */
export const LOG_VIEW_PARAMS = ["container", "previous", "lines", "last", "at", "since", "filter", "only", "level"] as const;

/** Drops a log view from params, when the page moves on to another object's logs. */
export function clearLogView(params: URLSearchParams): void {
  for (const key of LOG_VIEW_PARAMS) params.delete(key);
}

/**
 * The log view an address asks for: ?container=, ?previous=1 (0 for the
 * current run), ?lines=, ?last= (a "Last …" preset, from now), ?at= or
 * ?since= (a time), ?filter=, ?only=0 and ?level=.
 */
export function logViewFrom(params: URLSearchParams, now = Date.now()): LogView {
  const view: LogView = {};
  const container = params.get("container");
  if (container) view.container = container;
  const previous = params.get("previous");
  if (previous === "1") view.run = "previous";
  else if (previous === "0") view.run = "current";
  const linked = linkedRange(params.get("at"), params.get("since"));
  const last = params.get("last");
  const lines = Number(params.get("lines"));
  if (linked) view.range = linked;
  else if (last && SINCE_PRESETS.some((p) => p.value === last)) view.range = sinceRange(last, now);
  else if (params.has("lines") && (TAIL_CHOICES as readonly number[]).includes(lines)) view.range = { kind: "tail", lines };
  const filter = params.get("filter");
  if (filter) view.filter = filter;
  if (params.get("only") === "0") view.onlyMatching = false;
  const level = params.get("level")?.toUpperCase();
  if (level && (VIEW_LEVELS as readonly string[]).includes(level)) view.level = level as LogLevel;
  return view;
}

/** Puts view in params, as logViewFrom reads it, leaving out what is the viewer's default. */
export function writeLogView(params: URLSearchParams, view: LogView): void {
  clearLogView(params);
  if (view.container) params.set("container", view.container);
  if (view.run) params.set("previous", view.run === "previous" ? "1" : "0");
  const r = view.range;
  if (r?.kind === "tail" && r.lines !== DEFAULT_TAIL) params.set("lines", String(r.lines));
  else if (r?.kind === "since") params.set("last", r.preset);
  else if (r?.kind === "at") params.set("at", r.time);
  else if (r?.kind === "from") params.set("since", r.time);
  if (view.filter) {
    params.set("filter", view.filter);
    if (view.onlyMatching === false) params.set("only", "0");
  }
  if (view.level) params.set("level", view.level.toLowerCase());
}

/**
 * The search of a link to the line written at: this view around that time,
 * which opens scrolled to the line.
 */
export function lineSearch(search: string, at: number): string {
  const params = new URLSearchParams(search);
  for (const key of ["lines", "last", "since"]) params.delete(key);
  params.set("at", new Date(at).toISOString());
  return `?${params.toString()}`;
}

// Filter

/**
 * A compiled filter: what to find, a regular expression or the text itself
 * when it isn't a valid one, and the lines to hide. Case doesn't matter.
 */
export interface LogFilter {
  query: string;
  /** False when a part of the query isn't a valid regular expression and matches as plain text. */
  regex: boolean;
  /** Whether the query has something to find, beyond the !terms that hide lines. */
  finds: boolean;
  /** Whether the query has !terms. */
  hiding: boolean;
  /** Whether the text has what the query finds; true when it finds nothing (only hides). */
  test: (text: string) => boolean;
  /** Whether one of the query's !terms matches the text: its line is hidden, whatever Only matching lines says. */
  hides: (text: string) => boolean;
  /** Where it finds something, as [start, end) pairs, for highlighting. */
  ranges: (text: string) => Array<[number, number]>;
}

function isRegex(query: string): boolean {
  try {
    return RegExp(query, "i") instanceof RegExp;
  } catch {
    /* Not a valid regular expression: match it as text */
    return false;
  }
}

/** One part of a query as a pattern's source: itself when it is a valid regular expression, else its text escaped. */
function patternOf(part: string): { source: string; regex: boolean } {
  const regex = isRegex(part);
  return { source: regex ? part : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), regex };
}

/** A word at the start of a query that starts with "!" and has more after it. */
const HIDE_TERM = /^\s*!(\S+)(?:\s+|$)/;

/**
 * The filter a query asks for. Words at its start that start with "!" hide
 * the lines they match, each a regular expression or text as the rest is:
 * "!healthz !metrics timeout" shows the lines with "timeout" that match
 * neither. The rest, spaces and all, is what to find. A lone "!" is text,
 * and "\!" finds a "!" at the start.
 */
export function compileFilter(query: string): LogFilter | undefined {
  if (!query) return undefined;
  const hide: RegExp[] = [];
  let rest = query;
  let regex = true;
  for (let m = HIDE_TERM.exec(rest); m; m = HIDE_TERM.exec(rest)) {
    const term = patternOf(m[1]!);
    regex &&= term.regex;
    hide.push(new RegExp(term.source, "i"));
    rest = rest.slice(m[0].length);
  }
  const find = rest ? patternOf(rest) : undefined;
  if (find) regex &&= find.regex;
  const tester = find && new RegExp(find.source, "i");
  return {
    query,
    regex,
    finds: !!find,
    hiding: hide.length > 0,
    test: (text) => !tester || tester.test(text),
    hides: (text) => hide.some((re) => re.test(text)),
    ranges: (text) => {
      const out: Array<[number, number]> = [];
      if (!find) return out;
      const re = new RegExp(find.source, "gi");
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        // A pattern that can match nothing (a*) would loop on the same spot.
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        out.push([m.index, m.index + m[0].length]);
      }
      return out;
    },
  };
}

// The kubectl command for a whole log

/** A value as one shell word: as it is when it needs no quotes, else quoted. */
function shellWord(v: string): string {
  return /^[\w@%+=:,./-]+$/.test(v) ? v : shellEscape(v);
}

/**
 * The kubectl command that gets all of one container's log, for the note
 * after a download that got only its newest part: on the viewer's cluster,
 * with --context right after kubectl (the cluster KubeGlass shows needn't
 * be kubectl's current context), and each value quoted where a shell needs it.
 */
export function kubectlLogsCommand(o: { context?: string; namespace: string; pod: string; container: string; previous?: boolean; sinceSeconds?: number }): string {
  return [
    "kubectl",
    ...(o.context ? ["--context", shellWord(o.context)] : []),
    "logs", shellWord(o.pod), "-n", shellWord(o.namespace), "-c", shellWord(o.container),
    ...(o.previous ? ["--previous"] : []),
    ...(o.sinceSeconds ? [`--since=${o.sinceSeconds}s`] : []),
  ].join(" ");
}

// Errors in words

/** A stream error as a sentence for the person reading the logs. */
export function problemText(p: StreamProblem): { text: string; detail: string; final: boolean } {
  const { kind, detail, reason } = classifyLogError(p.message, p.code);
  const pod = p.pod ?? "";
  const container = p.container ?? "";
  switch (kind) {
    case "gone":
      return { text: t("logViewer.problem.gone", { pod }), detail, final: true };
    case "forbidden":
      return { text: t("logViewer.problem.forbidden", { pod }), detail, final: true };
    case "notStarted":
      return { text: reason ? t("logViewer.problem.notStartedWhy", { pod, container, reason }) : t("logViewer.problem.notStarted", { pod, container }), detail, final: false };
    case "noPrevious":
      return { text: t("logViewer.problem.noPrevious", { pod, container }), detail, final: true };
    case "noContainer":
      return { text: t("logViewer.problem.noContainer", { pod, container }), detail, final: true };
    case "capped":
      return { text: t("logViewer.problem.historyCapped", { pod }), detail, final: true };
    case "historyCut":
      return { text: t("logViewer.problem.historyCut", { pod }), detail, final: true };
    case "clusterDown":
      return { text: t("logViewer.problem.clusterDown", { pod }), detail, final: false };
    case "gaveUp":
      return { text: t("logViewer.problem.gaveUp", { pod }), detail, final: true };
    default:
      return { text: detail || t("logViewer.problem.unknown"), detail: "", final: false };
  }
}

// Text out

/** What follows a line the server cut: "… (line cut at 256 KiB of 391 KiB)". */
export function lineCutNote(line: StreamLogEntry): string | undefined {
  return line.cut ? t("logViewer.lineCut", { kept: formatBytes(line.cut.kept), full: formatBytes(line.cut.full) }) : undefined;
}

/** Lines as text for the clipboard or a file: the exact time first when times are shown, then the source tag; a cut line says so. */
export function linesAsText(lines: readonly StreamLogEntry[], opts: { times: boolean; tag?: (line: StreamLogEntry) => string | undefined }): string {
  return lines.map((l) => {
    const tag = opts.tag?.(l);
    const cut = lineCutNote(l);
    return `${opts.times ? `${exactLogTime(l.at)} ` : ""}${tag ? `[${tag}] ` : ""}${l.message}${cut ? ` ${cut}` : ""}`;
  }).join("\n");
}

// Links

/** Kinds whose detail page has a Logs tab: pods and the workloads that run them. */
const LOG_KINDS = new Set(["Pod", ...Object.values(WORKLOAD_LOG_KINDS)]);

/**
 * A link to an object's logs, opened around a time ("logs at this time" on
 * a Timeline or Events row) or since one, and on a container or its
 * previous run. Undefined for a kind without logs.
 */
export function logsHref(
  ref: { apiVersion?: string; kind: string; namespace?: string; name: string },
  opts: { at?: Date | string | number; since?: Date | string | number; container?: string; previous?: boolean } = {},
): string | undefined {
  if (!LOG_KINDS.has(ref.kind)) return undefined;
  const base = hrefFor(ref);
  if (!base) return undefined;
  const params = new URLSearchParams({ tab: "logs" });
  if (opts.container) params.set("container", opts.container);
  if (opts.previous) params.set("previous", "1");
  const at = opts.at != null ? exactLogTime(opts.at) : "";
  const since = opts.since != null ? exactLogTime(opts.since) : "";
  if (at) params.set("at", at);
  else if (since) params.set("since", since);
  return `${base}?${params}`;
}
