// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * LogViewer - a pod's or a workload's logs, live.
 *
 * Streams each chosen container of each pod (over HTTP when WebSockets
 * can't connect) and shows the lines in time order, tagged with their pod
 * and container when there are several. It follows the newest line until
 * the reader scrolls up, filters by level and by text (a regular expression,
 * or plain text when the query isn't one), reads the run before a restart,
 * opens at a time a link gives, and says what went wrong when a stream
 * fails. While the focus is inside it has k9s-style keys: / filter, n and N
 * matches, s follow, w wrap, t times, j JSON, f full screen, 0-5 time range,
 * p previous run, c copy, ⌘S download, g and G top and newest.
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  ArrowDown,
  Braces,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  Loader2,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RefreshCw,
  Search,
  SlidersHorizontal,
  WrapText,
  X,
} from "lucide-react";
import {
  type ComponentType,
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Select } from "@/components/ui";
import { type LogLevel, mergeByTime, type SourceStatus, type StreamLogEntry, type StreamProblem, useLogStream } from "@/hooks/observability/useLogStream";
import { keepTabIn } from "@/hooks/useFocusTrap";
import { useLatest } from "@/hooks/useLatest";
import { t } from "@/i18n";
import { isDemoMode } from "@/lib/api";
import { writeClipboard } from "@/lib/clipboard";
import { isShown, modalDialogOpen, OWN_KEYS } from "@/lib/key-scope";
import { useKeyView } from "@/lib/key-views";
import { withoutLeadingLevel, withoutLeadingTime } from "@/lib/log-utils";
import { cn, errorMessage, formatAge, isMac } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

import {
  ALL_CONTAINERS,
  compileFilter,
  DEFAULT_TAIL,
  defaultContainer,
  kubectlLogsCommand,
  lineCutNote,
  linesAsText,
  linkedRange,
  type LogFilter,
  type LogPod,
  type LogRange,
  logSources,
  type LogView,
  podContainerRuns,
  podContainers,
  podTags,
  problemText,
  rangeQuery,
  rangeValue,
  SINCE_PRESETS,
  sinceRange,
  stopReason,
  TAIL_CHOICES,
} from "./log-model";
import { styled } from "./log-text";
import { exactLogTime, formatLogTime } from "./log-time";
import type { LogAddress } from "./useLogAddress";
import { useLogFallback } from "./useLogFallback";
import { fetchWholeLog } from "./wholeLog";

export { ALL_CONTAINERS } from "./log-model";

export interface LogViewerProps {
  namespace: string;
  /** The pods to read: one, or a workload's. Their spec lists the containers, their status says which run is which. */
  pods: readonly LogPod[];
  /** The container to open on, or ALL_CONTAINERS. By default a pod shows all of its containers, a workload its default one. */
  container?: string;
  /** No container picker: the split view gives each pane one container. */
  lockContainer?: boolean;
  /** Open on the run before the last restart. */
  previous?: boolean;
  /** Open around this time (RFC 3339), for "logs at this time" links. */
  at?: string | null;
  /** Open with the lines since this time (RFC 3339). */
  since?: string | null;
  /** What the header calls the logs, e.g. "Deployment web"; the pod's name by default. */
  label?: string;
  /** More controls at the end of the toolbar (the split view's layout switch). */
  toolbarExtra?: ReactNode;
  /** Pods the cluster no longer has (their page found none): their lines stay, with a note that they are gone. */
  gonePods?: readonly string[];
  /**
   * In the dock, beside the page: it doesn't take the focus when it opens,
   * and ⌘F opens its filter only while the focus is in it, so the page
   * keeps its keys.
   */
  docked?: boolean;
  /** The cluster to read when it isn't the one the app shows: a dock tab's own. */
  cluster?: string;
  /**
   * Takes the focus as it opens, when nothing else has it (a Logs tab, l on
   * a list); false where the logs are one part of a page (an application's).
   */
  takeFocus?: boolean;
  /**
   * The page's address, which keeps what the reader picks (container, run,
   * range, filter, level) for a reload or a copied link, and gives each
   * line a link. Only the page's own viewer: not the dock's or a split pane's.
   */
  address?: LogAddress;
}

const LEVELS: readonly LogLevel[] = ["ERROR", "WARN", "INFO", "DEBUG"];

/** How long after the last change the view goes to the address. */
const ADDRESS_WRITE_MS = 300;

/** The level's name on its line. */
const LEVEL_LABEL: Record<LogLevel, string> = {
  ERROR: "text-log-error",
  WARN: "text-log-warn",
  INFO: "text-log-info",
  DEBUG: "text-log-debug",
};
/** The 3 px bar at the left of a line: warnings and errors only. */
const LEVEL_BAR: Record<LogLevel, string> = {
  ERROR: "border-l-status-error",
  WARN: "border-l-status-warning",
  INFO: "border-l-transparent",
  DEBUG: "border-l-transparent",
};
const LEVEL_TINT: Record<LogLevel, string> = {
  ERROR: "bg-log-error-muted",
  WARN: "bg-log-warn-muted",
  INFO: "",
  DEBUG: "",
};
/** Settings › Enhanced log colors: the message in its level's color, every level with a bar and a tint. */
const RICH_BAR: Record<LogLevel, string> = { ...LEVEL_BAR, INFO: "border-l-status-info/50", DEBUG: "border-l-content-tertiary/40" };
const RICH_TINT: Record<LogLevel, string> = { ...LEVEL_TINT, INFO: "bg-log-info-muted", DEBUG: "bg-log-debug-muted" };
/** Settings › Debug log styling: DEBUG lines set apart with a gray bar and tint. */
const DEBUG_BAR = "border-l-content-tertiary/40";
const DEBUG_TINT = "bg-log-debug-muted";

/** Colors that tell pods or containers apart (the category hues, readable as text). */
const TAG_COLORS = ["text-accent", "text-accent-purple", "text-accent-teal", "text-accent-amber"];

/** A row's height before it is measured, in rem: a 1.125rem line and 2 px of padding. */
const ROW_ESTIMATE_REM = 1.25;

/** The root font size in px, which Settings › Text size changes. */
function remPx(): number {
  const size = typeof document === "undefined" ? NaN : parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(size) && size > 0 ? size : 16;
}

/** How close to the bottom counts as at the bottom, so following resumes. */
const BOTTOM_SLACK = 24;
/** How long after a wheel, key or touch the scroll that follows counts as the reader's. */
const USER_SCROLL_MS = 600;

const SINCE_LABEL: Record<string, () => string> = {
  "1m": () => t("logViewer.last1m"),
  "5m": () => t("logViewer.last5m"),
  "15m": () => t("logViewer.last15m"),
  "30m": () => t("logViewer.last30m"),
  "1h": () => t("logViewer.last1h"),
  "6h": () => t("logViewer.last6h"),
  "24h": () => t("logViewer.last24h"),
};

/** Recursively render a JSON value as safely-highlighted React elements. */
function renderJsonValue(value: unknown, indent: number): ReactNode {
  if (value === null) return <span className="text-status-warning">{/* i18n-ignore */}null</span>;
  if (typeof value === "boolean") return <span className="text-status-warning">{String(value)}</span>;
  if (typeof value === "number") return <span className="text-status-info">{String(value)}</span>;
  if (typeof value === "string") return <span className="text-status-success">&quot;{value}&quot;</span>;

  const pad = "  ".repeat(indent);
  const innerPad = "  ".repeat(indent + 1);

  if (Array.isArray(value)) {
    if (value.length === 0) return <>{"[]"}</>;
    return (
      <>
        {"[\n"}
        {value.map((item, i) => (
          <Fragment key={i}>
            {innerPad}
            {renderJsonValue(item, indent + 1)}
            {i < value.length - 1 ? "," : ""}
            {"\n"}
          </Fragment>
        ))}
        {pad}{"]"}
      </>
    );
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return <>{"{}"}</>;
    return (
      <>
        {"{\n"}
        {entries.map(([key, val], i) => (
          <Fragment key={key}>
            {innerPad}
            <span className="text-accent-purple">&quot;{key}&quot;</span>
            {": "}
            {renderJsonValue(val, indent + 1)}
            {i < entries.length - 1 ? "," : ""}
            {"\n"}
          </Fragment>
        ))}
        {pad}{"}"}
      </>
    );
  }

  // JSON.parse returns nothing else.
  return null;
}

/** Whether el is in the tab bar of the tab panel root is in: the page's own, not the dock's. */
function onOwnTabBar(el: Element, root: Element): boolean {
  const bar = el.closest("[role=tablist]");
  const labels = root.closest("[role=tabpanel]")?.getAttribute("aria-labelledby")?.split(/\s+/) ?? [];
  return !!bar && labels.some((id) => {
    const tab = id ? document.getElementById(id) : null;
    return !!tab && bar.contains(tab);
  });
}

/** The viewer's keys it takes while the focus is on its page's tab bar or nowhere (not the digits, which pick tabs there). */
const VIEWER_KEYS = new Set(["/", "n", "N", "s", "w", "t", "j", "f", "c", "p", "g", "G"]);

interface RowLook {
  rich: boolean;
  debugStyling: boolean;
  wrap: boolean;
  times: boolean;
  expandJson: boolean;
  hour12: boolean;
  gutterCh: number;
  timeCh: number;
  tagCh: number;
}

/** One line of the log. */
const LogRow = memo(function LogRow({ line, n, look, tag, tagColor, filter, current, target, copied, onCopy, href, onLink }: {
  line: StreamLogEntry;
  n: number;
  look: RowLook;
  tag?: string;
  tagColor?: string;
  filter?: LogFilter;
  current: boolean;
  target: boolean;
  copied: boolean;
  onCopy: (line: StreamLogEntry) => void;
  /** A link to the line, on its number: it opens this view at the line. */
  href?: string;
  onLink?: (line: StreamLogEntry, n: number, href: string) => void;
}) {
  const lvl = line.level;
  const bar = look.rich ? RICH_BAR[lvl] : lvl === "DEBUG" && look.debugStyling ? DEBUG_BAR : LEVEL_BAR[lvl];
  const tint = look.rich ? RICH_TINT[lvl] : lvl === "DEBUG" && look.debugStyling ? DEBUG_TINT : LEVEL_TINT[lvl];
  const time = look.times ? formatLogTime(line.at, { hour12: look.hour12 }) : "";
  // The time and level have columns of their own, so the message doesn't
  // repeat the ones the program wrote at its start.
  const text = useMemo(() => {
    const body = time ? withoutLeadingTime(line.message) : line.message;
    return line.levelKnown ? withoutLeadingLevel(body) : body;
  }, [line.message, line.levelKnown, time]);
  return (
    <div
      onDoubleClick={() => onCopy(line)}
      className={cn(
        // On a narrow viewer the time, level and tag run in front of the
        // message, so wrapped lines use the full width; wider, they are columns.
        "group border-l-[3px] @lg/logs:flex @lg/logs:items-start",
        !look.wrap && "w-max min-w-full whitespace-pre",
        bar,
        current ? "bg-accent-subtle ring-1 ring-inset ring-accent/50" : target ? "bg-accent-muted" : cn(tint, "hover:bg-surface-inset/60"),
      )}
    >
      {href && onLink ? (
        // The mouse's way to a link to the line, as a code host's line
        // numbers are; a click copies it, ⌘-click opens it in a new tab.
        <a
          href={href}
          tabIndex={-1}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
            e.preventDefault();
            onLink(line, n, href);
          }}
          className="hidden shrink-0 select-none border-r border-border/50 px-1.5 py-px text-right text-xs tabular-nums text-content-tertiary hover:text-content-link hover:underline @lg/logs:block"
          style={{ width: `${look.gutterCh}ch` }}
          title={t("logViewer.lineLink")}
          aria-label={t("logViewer.lineLinkName", { n })}
        >
          {n}
        </a>
      ) : (
        <span
          className="hidden shrink-0 select-none border-r border-border/50 px-1.5 py-px text-right text-xs tabular-nums text-content-tertiary @lg/logs:block"
          style={{ width: `${look.gutterCh}ch` }}
          aria-hidden="true"
        >
          {n}
        </span>
      )}
      {time && (
        <span
          className="mr-1.5 whitespace-nowrap py-px pl-1.5 text-xs tabular-nums text-content-tertiary @lg/logs:mr-0 @lg/logs:inline-block @lg/logs:shrink-0 @lg/logs:pr-1.5"
          style={{ minWidth: `calc(${look.timeCh}ch + 0.75rem)` }}
          title={exactLogTime(line.at)}
        >
          {time}
        </span>
      )}
      <span className={cn("mr-1.5 inline-block w-[5ch] shrink-0 whitespace-nowrap py-px text-xs font-semibold", !time && "pl-1.5 box-content", LEVEL_LABEL[lvl])}>
        {line.levelKnown ? lvl : ""}
      </span>
      {tag && (
        <span
          className={cn("mr-1.5 whitespace-nowrap py-px text-xs font-semibold @lg/logs:mr-0 @lg/logs:w-(--tag-w) @lg/logs:shrink-0 @lg/logs:truncate @lg/logs:pr-1.5", tagColor)}
          style={{ ["--tag-w" as string]: `calc(${look.tagCh}ch + 0.375rem)` }}
          title={tag}
        >
          {tag}
        </span>
      )}
      <span
        className={cn(
          "py-px pr-2 @lg/logs:min-w-0 @lg/logs:flex-1",
          look.rich ? LEVEL_LABEL[lvl] : "text-content",
          look.wrap ? "whitespace-pre-wrap wrap-anywhere" : "whitespace-pre",
          !time && !tag && "@lg/logs:pl-0",
        )}
      >
        {line.isJson && look.expandJson
          ? <span className={cn("block text-xs leading-[1.125rem] [word-break:normal]", look.wrap ? "whitespace-pre-wrap wrap-anywhere" : "whitespace-pre")}>{renderJsonValue(line.parsed, 0)}</span>
          : styled(text, line.spans, line.message.length - text.length, filter)}
        {line.cut && <span className="ml-1 italic text-content-tertiary">{lineCutNote(line)}</span>}
      </span>
      <span className="hidden w-5 shrink-0 items-center justify-center py-px @lg/logs:flex" aria-hidden="true">
        {copied
          ? <Check className="size-2.5 text-status-success" />
          : <Copy className="size-2.5 text-content-tertiary/0 transition-colors group-hover:text-content-tertiary/50" />}
      </span>
    </div>
  );
});

/** A toolbar button with an icon, its name (shown when there's room) and its key. */
function ToolButton({ icon: Icon, label, keys, pressed, onClick, withName = "wide", className, ...rest }: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  /** The key, as the tooltip shows it. */
  keys?: string;
  pressed?: boolean;
  onClick: () => void;
  /** When the name shows beside the icon: on a wide viewer, always, or never. */
  withName?: "wide" | "always" | "never";
  className?: string;
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "className">) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={pressed}
      aria-label={withName === "always" ? undefined : label}
      aria-keyshortcuts={keys && keys.length === 1 ? keys : undefined}
      title={keys ? t("logViewer.withKey", { label, key: keys }) : label}
      className={cn("kg-btn h-8 gap-1 rounded-md px-2 text-xs @3xl/logs:h-7 @3xl/logs:px-1.5", pressed && "bg-accent-muted text-accent", className)}
      {...rest}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      {/* Names only where the whole toolbar still fits on one row with them. */}
      {withName !== "never" && <span className={withName === "wide" ? "hidden @min-[90rem]/logs:inline" : undefined}>{label}</span>}
    </button>
  );
}

/** Whether the filters let a line through. A filter's !terms hide lines whether or not only matching lines are shown. */
function shows(l: StreamLogEntry, level: LogLevel | "all", filter: LogFilter | undefined, onlyMatching: boolean): boolean {
  if (level !== "all" && l.level !== level) return false;
  if (filter?.hides(l.message)) return false;
  return !(filter && onlyMatching && !filter.test(l.message));
}

// Wrap, Time and JSON are the reader's settings, kept for every log viewer.
const toggleLogWrap = () => { const s = useAppStore.getState(); s.setLogWrap(!s.logWrap); };
const toggleLogTimes = () => { const s = useAppStore.getState(); s.setLogTimes(!s.logTimes); };
const toggleLogJson = () => { const s = useAppStore.getState(); s.setLogJson(!s.logJson); };

function LogViewerBase({ namespace, pods, container: initialContainer, lockContainer = false, previous = false, at, since, label, toolbarExtra, gonePods, docked = false, cluster, takeFocus = true, address }: LogViewerProps) {
  // What the address said when the viewer opened, for a reload or a copied link.
  const [fromAddress] = useState(() => address?.read());
  const podNames = useMemo(() => pods.map((p) => p.metadata?.name ?? "").filter(Boolean), [pods]);
  const multiPod = podNames.length > 1;
  const { names: containers, init: initContainers } = useMemo(() => podContainers(pods), [pods]);
  const rich = useAppStore((s) => s.logEnhancedColors);
  const debugStyling = useAppStore((s) => s.logDebugStyling);
  const hour12 = useAppStore((s) => s.timeFormat === "12h");

  // Which container: what the link or the parent asked for, else all of a
  // pod's containers, or a workload's default one (as kubectl logs picks).
  const [chosenContainer, setChosenContainer] = useState(fromAddress?.container ?? initialContainer);
  const fallbackContainer = multiPod ? (defaultContainer(pods[0]) ?? containers[0]) : containers.length > 1 ? ALL_CONTAINERS : containers[0];
  const container = chosenContainer && (chosenContainer === ALL_CONTAINERS || containers.includes(chosenContainer)) ? chosenContainer : (fallbackContainer ?? "");
  const shownKey = container === ALL_CONTAINERS ? containers.join(",") : container;
  const shown = useMemo(() => (shownKey ? shownKey.split(",") : []), [shownKey]);
  const multiContainer = shown.length > 1;

  const runs = useMemo(() => podContainerRuns(pods, shown), [pods, shown]);
  // Which run the reader chose; until they do, the run before when it stopped recently.
  const [runChoice, setRunChoice] = useState<"current" | "previous" | undefined>(fromAddress?.run ?? (previous ? "previous" : undefined));
  const hasPrevious = runs.some((r) => r.run.stopped && !r.run.currentIsStopped);
  const preferPrevious = runs.length === 1 && runs[0]!.run.preferPrevious;
  const showPrevious = hasPrevious && (runChoice ? runChoice === "previous" : preferPrevious);

  // How much: a link's time, else the last 500 lines. A view in the address
  // keeps its link's time on offer once the reader picks another range there.
  const linkedNow = useMemo(() => linkedRange(at, since), [at, since]);
  const [linkedAtOpen] = useState(() => {
    const r = fromAddress?.range;
    return r?.kind === "at" || r?.kind === "from" ? r : linkedNow;
  });
  const linked = address ? linkedAtOpen : linkedNow;
  const [range, setRange] = useState<LogRange>(fromAddress?.range ?? linked ?? { kind: "tail", lines: DEFAULT_TAIL });
  const [lastTail, setLastTail] = useState(DEFAULT_TAIL);
  const query = useMemo(() => rangeQuery(range), [range]);

  const sources = useMemo(() => logSources(runs, showPrevious), [runs, showPrevious]);
  const stream = useLogStream({
    namespace,
    sources,
    tailLines: query.tailLines,
    sinceTime: query.sinceTime,
    previous: showPrevious,
    maxLines: query.maxLines,
    // Without sources for a moment (a rollout's pods all replaced) the lines stay.
    enabled: !!namespace,
    cluster,
  });
  // The sources read over HTTP; the key keeps the list the same while statuses change.
  const unavailableKey = JSON.stringify(stream.statuses.filter((s) => s.phase === "unavailable").map((s) => s.source));
  const unavailable = useMemo(() => JSON.parse(unavailableKey) as typeof sources, [unavailableKey]);
  const fallback = useLogFallback({
    namespace,
    sources: unavailable,
    tailLines: query.tailLines,
    sinceTime: query.sinceTime,
    previous: showPrevious,
    maxLines: query.maxLines,
    enabled: unavailable.length > 0,
    cluster,
  });
  const liveLines = useMemo(
    () => (fallback.logs.length === 0 ? stream.logs : stream.logs.length === 0 ? fallback.logs : mergeByTime(stream.logs, fallback.logs, query.maxLines)),
    [stream.logs, fallback.logs, query.maxLines],
  );
  // Paused, the view keeps the lines it had: with a full buffer each new
  // batch drops the oldest, which would move every line under the reader.
  // Other lines asked for (a range, a container) show at once.
  const linesKey = JSON.stringify([namespace, cluster, shownKey, showPrevious, range]);
  // Lines the stream's buffer no longer holds: past query.maxLines the oldest go.
  const wentOut = Math.max(0, stream.received - stream.logs.length);
  // With what had come and gone by then, to count what comes while paused.
  const [paused, setPaused] = useState<{ key: string; lines: StreamLogEntry[]; wentOut: number; received: number } | null>(null);
  const frozen = paused?.key === linesKey ? paused.lines : null;
  const lines = frozen ?? liveLines;
  // A line's number counts the lines before it that went, so it stays with the line.
  const numberFrom = frozen ? paused!.wentOut : wentOut;

  // How the streams are doing.
  const statuses = stream.statuses;
  const problems = useMemo(() => {
    // A deleted pod's stream often ends as a stopped container's would, so
    // its page saying the pod is gone counts as the stream saying so.
    const gone = (gonePods ?? []).map((pod): StreamProblem => ({ pod, message: /* i18n-ignore */ `pods "${pod}" not found` }));
    const all: StreamProblem[] = [...gone, ...statuses.flatMap((s) => s.problems), ...fallback.problems];
    // Once per sentence: several containers' streams of one deleted pod say the same.
    const seen = new Set<string>();
    return all.filter((p) => {
      const k = problemText(p).text;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }, [statuses, fallback.problems, gonePods]);
  const started = sources.length > 0 && statuses.length === sources.length;
  // Before the first answer: still connecting (or trying again), or reading over HTTP.
  const connecting = sources.length > 0 && (!started || statuses.some((s) => !s.answered && (s.phase === "connecting" || s.phase === "retrying")));
  const waitingForAnswer = connecting || fallback.loading;
  const following = statuses.some((s) => (s.phase === "open" || (s.phase === "retrying" && !s.lost)) && s.source.follow) || unavailable.some((s) => s.follow);
  const dropped = statuses.find((s) => s.lost && (s.phase === "retrying" || s.phase === "ended"));
  const gaveUp = statuses.some((s) => s.phase === "ended" && s.source.follow && (s.lost || s.problems.some((p) => problemText(p).final === false)));
  const demo = isDemoMode();

  // Filters.
  const [levelFilter, setLevelFilter] = useState<LogLevel | "all">(fromAddress?.level ?? "all");
  const [filterOpen, setFilterOpen] = useState(!!fromAddress?.filter);
  const [queryText, setQueryText] = useState(fromAddress?.filter ?? "");
  const [onlyMatching, setOnlyMatching] = useState(fromAddress?.onlyMatching ?? true);
  const filter = useMemo(() => compileFilter(queryText), [queryText]);
  const visible = useMemo(() => {
    const out: number[] = [];
    lines.forEach((l, i) => {
      if (shows(l, levelFilter, filter, onlyMatching)) out.push(i);
    });
    return out;
  }, [lines, levelFilter, filter, onlyMatching]);
  const matches = useMemo(() => {
    if (!filter?.finds) return [];
    if (onlyMatching) return visible.map((_, pos) => pos);
    return visible.flatMap((i, pos) => (filter.test(lines[i]!.message) ? [pos] : []));
  }, [filter, onlyMatching, visible, lines]);
  const [matchLine, setMatchLine] = useState<number | undefined>();
  const matchIdx = matchLine == null ? -1 : matches.findIndex((pos) => lines[visible[pos]!]?.id === matchLine);

  // The errors and warnings among the lines a text filter lets through, as
  // the line count: with the filter on, the header said "151 lines · 750
  // errors". Every level counts, since the badges switch the level filter.
  const counts = useMemo(() => {
    let errors = 0;
    let warnings = 0;
    for (const l of lines) {
      if (!shows(l, "all", filter, onlyMatching)) continue;
      if (l.level === "ERROR") errors++;
      else if (l.level === "WARN") warnings++;
    }
    return { errors, warnings };
  }, [lines, filter, onlyMatching]);
  // How many of the level's lines the filter's !terms hide.
  const hiddenCount = useMemo(() => {
    if (!filter?.hiding) return 0;
    let n = 0;
    for (const l of lines) if ((levelFilter === "all" || l.level === levelFilter) && filter.hides(l.message)) n++;
    return n;
  }, [lines, filter, levelFilter]);

  // Display.
  const wrap = useAppStore((s) => s.logWrap);
  const times = useAppStore((s) => s.logTimes);
  const expandJson = useAppStore((s) => s.logJson);
  const [fullscreen, setFullscreen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [copiedLine, setCopiedLine] = useState<number | null>(null);
  const optionsId = useId();

  const tags = useMemo(() => podTags(podNames), [podNames]);
  const tagOf = useCallback((l: StreamLogEntry): string | undefined => {
    const pod = multiPod && l.podName ? (tags.get(l.podName) ?? l.podName) : undefined;
    const c = multiContainer ? l.containerName : undefined;
    return pod && c ? `${pod}/${c}` : (pod ?? c);
  }, [multiPod, multiContainer, tags]);
  const tagColorOf = useCallback((l: StreamLogEntry): string | undefined => {
    const index = multiContainer ? shown.indexOf(l.containerName ?? "") : podNames.indexOf(l.podName ?? "");
    return index >= 0 ? TAG_COLORS[index % TAG_COLORS.length] : undefined;
  }, [multiContainer, shown, podNames]);
  const tagCh = useMemo(() => {
    if (!multiPod && !multiContainer) return 0;
    const podLen = multiPod ? Math.max(...podNames.map((p) => (tags.get(p) ?? p).length)) : 0;
    const cLen = multiContainer ? Math.max(...shown.map((c) => c.length)) : 0;
    return Math.min(24, podLen + cLen + (podLen && cLen ? 1 : 0));
  }, [multiPod, multiContainer, podNames, tags, shown]);
  const timeCh = useMemo(() => {
    const first = lines[0];
    const last = lines[lines.length - 1];
    return Math.max(12, first ? formatLogTime(first.at, { hour12 }).length : 0, last ? formatLogTime(last.at, { hour12 }).length : 0);
  }, [lines, hour12]);
  // Rows re-render when this changes, so it holds only what they show:
  // the gutter's width changes with the number of digits, not every line.
  const gutterCh = String(lines.length).length + 2;
  const look: RowLook = useMemo(
    () => ({ rich, debugStyling, wrap, times, expandJson, hour12, gutterCh, timeCh, tagCh }),
    [rich, debugStyling, wrap, times, expandJson, hour12, gutterCh, timeCh, tagCh],
  );

  // Scrolling. Only the reader turns following off: a wheel, a key, a touch
  // or a drag of the scrollbar that moves up. While following, every render
  // (new lines, rows measured taller than estimated, a resize) scrolls to the
  // bottom again, until it stays there.
  const rootRef = useRef<HTMLDivElement>(null);
  // The shortcut list (?) shows the log viewer's keys first while one is on the page.
  useKeyView("logs");
  const scrollRef = useRef<HTMLDivElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const [follow, setFollow] = useState(range.kind !== "at");
  // What the scroll code reads: set at once by the wheel or key that stops
  // following, before React renders, so that render can't scroll back down.
  const followRef = useRef(follow);
  const userUntil = useRef(0);
  const pointerDown = useRef(false);
  const touchY = useRef(0);
  // A link's time keeps its line in view until the reader moves.
  const targetDone = useRef(false);

  const [rowEstimate] = useState(() => ROW_ESTIMATE_REM * remPx());
  const virtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowEstimate,
    overscan: 30,
    getItemKey: (i) => lines[visible[i]!]?.id ?? i,
    initialRect: { width: 800, height: 600 },
  });

  // What came since the pause: the lines the buffer holds that pass the
  // filters, how many came in all, and how many of those went out of the
  // buffer before they were shown (a busy pod fills it in seconds).
  const sincePause = useMemo(() => {
    if (!frozen || !paused) return { shown: 0, came: 0, lost: 0 };
    const had = new Set(frozen.map((l) => l.id));
    let stillHere = 0;
    let shown = 0;
    for (const l of liveLines) {
      if (had.has(l.id)) stillHere++;
      else if (shows(l, levelFilter, filter, onlyMatching)) shown++;
    }
    const lost = Math.max(0, wentOut - paused.wentOut - (frozen.length - stillHere));
    return { shown, came: stream.received - paused.received, lost };
  }, [frozen, paused, liveLines, levelFilter, filter, onlyMatching, wentOut, stream.received]);
  const lostWhilePaused = useLatest(sincePause.lost);
  // The lines that came while paused and went before they were shown, said once following again.
  const [skipped, setSkipped] = useState<{ key: string; count: number } | null>(null);
  const pause = useCallback(() => {
    targetDone.current = true;
    if (!followRef.current) return;
    followRef.current = false;
    setPaused({ key: linesKey, lines: liveLines, wentOut, received: stream.received });
    setSkipped(null);
    setFollow(false);
  }, [linesKey, liveLines, wentOut, stream.received]);
  const resume = useCallback(() => {
    targetDone.current = true;
    if (!followRef.current) setSkipped(lostWhilePaused.current > 0 ? { key: linesKey, count: lostWhilePaused.current } : null);
    followRef.current = true;
    setPaused(null);
    setFollow(true);
  }, [linesKey, lostWhilePaused]);
  const skippedLines = skipped?.key === linesKey ? skipped.count : 0;
  const filtered = levelFilter !== "all" || (!!filter && (onlyMatching || filter.hiding));
  // Every line that came, when none went unseen or none is filtered out; else the ones to see, and more.
  const newLinesText = sincePause.lost === 0
    ? sincePause.shown > 0 ? t("logViewer.newLines", { count: sincePause.shown }) : undefined
    : filtered ? t("logViewer.newLinesMore", { count: sincePause.shown }) : t("logViewer.newLines", { count: sincePause.came });

  useLayoutEffect(() => {
    if (!followRef.current) return;
    const el = scrollRef.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight > 1) el.scrollTop = el.scrollHeight;
  });

  const markUser = useCallback((ms = USER_SCROLL_MS) => {
    userUntil.current = Math.max(userUntil.current, performance.now() + ms);
    targetDone.current = true;
  }, []);
  const canScrollUp = () => (scrollRef.current?.scrollTop ?? 0) > 0;

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const now = performance.now();
    if (!pointerDown.current && now > userUntil.current) return;
    targetDone.current = true;
    // Momentum keeps scrolling after the finger or the wheel stops.
    userUntil.current = Math.max(userUntil.current, now + 150);
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_SLACK;
    if (atBottom) resume();
    else pause();
  }, [pause, resume]);

  useEffect(() => {
    const up = () => { pointerDown.current = false; };
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, []);

  // A link's time: the first line written then or after.
  const targetPos = useMemo(() => {
    if (range.kind !== "at") return -1;
    const when = Date.parse(range.time);
    return visible.findIndex((i) => lines[i]!.at >= when);
  }, [range, visible, lines]);
  // The server sends a busy log's last 50,000 lines, which may all come after the link's time.
  const targetCut = range.kind === "at" && lines.length >= query.maxLines && lines[0]!.at > Date.parse(range.time);
  // What the viewer holds of a longer log: the newest lines once the oldest
  // went out of the buffer, or the server's last 50,000 of a whole log or a
  // time range. Download then gets the whole log from the server.
  const keptNote = wentOut > 0
    ? t("logViewer.keptNewest", { count: stream.logs.length })
    : query.tailLines === 0 && !targetCut && stream.received >= query.maxLines ? t("logViewer.keptLast", { count: query.maxLines }) : undefined;
  const holdsAll = !keptNote && skippedLines === 0;
  const targetLine = targetPos >= 0 && !targetCut ? lines[visible[targetPos]!]?.id : undefined;
  const settled = statuses.length > 0 && statuses.every((s) => s.phase !== "connecting");
  // The history comes in batches, a container's at a time, with no word
  // that it is all there. Until the reader moves, the view keeps the line
  // centered as lines arrive around it, or shows the newest while it hasn't
  // come yet; with none for 2 s after the streams opened, it says so.
  useEffect(() => {
    if (range.kind !== "at" || targetDone.current || visible.length === 0) return;
    virtualizer.scrollToIndex(targetPos >= 0 ? targetPos : visible.length - 1, { align: targetPos >= 0 ? "center" : "end" });
  }, [range, targetPos, visible.length, virtualizer]);
  const [missingFor, setMissingFor] = useState<LogRange>();
  useEffect(() => {
    if (range.kind !== "at" || targetPos >= 0 || !settled || visible.length === 0) return;
    const timer = setTimeout(() => setMissingFor(range), 2_000);
    return () => clearTimeout(timer);
  }, [range, targetPos, settled, visible.length]);
  const targetMissing = range.kind === "at" && missingFor === range && visible.length > 0 && targetPos < 0;

  const goToMatch = useCallback((dir: 1 | -1) => {
    if (matches.length === 0) return;
    let k: number;
    if (matchIdx >= 0) {
      k = (matchIdx + dir + matches.length) % matches.length;
    } else if (follow) {
      // From the newest line, the nearest match is the last one.
      k = matches.length - 1;
    } else {
      const items = virtualizer.getVirtualItems();
      const top = items.find((it) => it.end > (scrollRef.current?.scrollTop ?? 0))?.index ?? 0;
      const after = matches.findIndex((pos) => pos >= top);
      k = dir === 1 ? (after >= 0 ? after : 0) : after > 0 ? after - 1 : matches.length - 1;
    }
    const pos = matches[k]!;
    setMatchLine(lines[visible[pos]!]!.id);
    pause();
    virtualizer.scrollToIndex(pos, { align: "center" });
  }, [matches, matchIdx, follow, lines, visible, virtualizer, pause]);

  const copyLine = useCallback((line: StreamLogEntry) => {
    writeClipboard(line.message).then(() => setCopiedLine(line.id)).catch(() => setCopyNote(t("logViewer.copyFailed")));
  }, []);
  useEffect(() => {
    if (copiedLine == null) return;
    const timer = setTimeout(() => setCopiedLine(null), 1500);
    return () => clearTimeout(timer);
  }, [copiedLine]);

  const shownText = useCallback(
    () => linesAsText(visible.map((i) => lines[i]!), { times, tag: multiPod || multiContainer ? tagOf : undefined }),
    [visible, lines, times, multiPod, multiContainer, tagOf],
  );
  // Said in the viewer rather than a toast, which full screen would cover.
  const [note, setCopyNote] = useState<string | { text: string; ms: number }>();
  const copyNote = typeof note === "string" ? note : note?.text;
  const copyAll = useCallback(() => {
    const count = visible.length;
    writeClipboard(shownText())
      .then(() => setCopyNote(t("logViewer.copiedLines", { count })))
      .catch(() => setCopyNote(t("logViewer.copyFailed")));
  }, [visible.length, shownText]);
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setCopyNote(undefined), typeof note === "string" ? 2_500 : note.ms);
    return () => clearTimeout(timer);
  }, [note]);

  // What the reader picks goes to the address, once typing in the filter
  // pauses: each write renders the page again.
  const save = address?.save;
  const view = useMemo<LogView>(() => ({
    container: chosenContainer, run: runChoice, range, filter: queryText || undefined, onlyMatching,
    level: levelFilter === "all" ? undefined : levelFilter,
  }), [chosenContainer, runChoice, range, queryText, onlyMatching, levelFilter]);
  useEffect(() => {
    if (!save) return;
    const timer = setTimeout(() => save(view), ADDRESS_WRITE_MS);
    return () => clearTimeout(timer);
  }, [save, view]);
  const copyLineLink = useCallback((_line: StreamLogEntry, n: number, href: string) => {
    writeClipboard(new URL(href, window.location.origin).toString())
      .then(() => setCopyNote(t("logViewer.lineLinkCopied", { n })))
      .catch(() => setCopyNote(t("logViewer.copyFailed")));
  }, []);
  const saveFile = useCallback((text: string) => {
    const blob = new Blob([text], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const which = container === ALL_CONTAINERS ? "all-containers" : container;
    a.download = `${(label ?? podNames[0] ?? "logs").replace(/\s+/g, "-").toLowerCase()}${which ? `-${which}` : ""}${showPrevious ? "-previous" : ""}-logs.txt`;
    a.click();
    URL.revokeObjectURL(url);
  }, [container, label, podNames, showPrevious]);
  // Every line of what the viewer shows, from the server: the whole log, or
  // the time range picked, where the viewer holds only its newest lines or
  // the server's last 50,000. A container's log longer than the server
  // sends comes as its newest 10 MiB (wholeLog).
  const [downloading, setDownloading] = useState(false);
  const timeRange = !!query.sinceTime;
  const downloadWhole = useCallback(async () => {
    if (downloading) return;
    setDownloading(true);
    setCopyNote({ text: t("logViewer.downloadingWhole"), ms: 120_000 });
    try {
      const targets = runs.filter((r) => !showPrevious || (r.run.stopped && !r.run.currentIsStopped)).map((r) => ({ pod: r.pod, container: r.container }));
      const sinceSeconds = query.sinceTime ? Math.max(1, Math.ceil((Date.now() - Date.parse(query.sinceTime)) / 1000)) : undefined;
      const tag = multiPod || multiContainer ? (pod: string, c: string) => tagOf({ podName: pod, containerName: c } as StreamLogEntry) : undefined;
      const whole = await fetchWholeLog({ namespace, targets, previous: showPrevious, cluster, tag, sinceSeconds });
      saveFile(whole.text);
      const [one] = whole.capped;
      const said = whole.left > 0
        ? t("logViewer.downloadedSome", { count: targets.length - whole.left, total: targets.length })
        : whole.capped.length > 1 ? t("logViewer.downloadedNewest", { count: whole.capped.length })
          : one ? t("logViewer.downloadedNewestOne", { pod: one.pod, container: one.container, command: kubectlLogsCommand({ context: cluster || useAppStore.getState().currentContext, namespace, ...one, previous: showPrevious, sinceSeconds }) })
            : t(sinceSeconds ? "logViewer.downloadedRange" : "logViewer.downloadedWhole");
      setCopyNote({ text: said, ms: whole.left > 0 || whole.capped.length > 0 ? 15_000 : 2_500 });
    } catch (err) {
      setCopyNote({ text: t("logViewer.downloadFailed", { reason: errorMessage(err) }), ms: 10_000 });
    } finally {
      setDownloading(false);
    }
  }, [downloading, runs, showPrevious, namespace, cluster, multiPod, multiContainer, tagOf, saveFile, query.sinceTime]);
  const downloadWholeLabel = t(timeRange ? "logViewer.downloadRange" : "logViewer.downloadWhole");
  // What the viewer shows, when it holds every line of the range it shows.
  const download = useCallback(() => {
    if (holdsAll) saveFile(shownText());
    else void downloadWhole();
  }, [holdsAll, saveFile, shownText, downloadWhole]);

  const chooseRange = useCallback((value: string) => {
    targetDone.current = false;
    if (value.startsWith("tail:")) {
      const n = Number(value.slice(5));
      setLastTail(n);
      setRange({ kind: "tail", lines: n });
    } else if (value.startsWith("since:")) {
      setRange(sinceRange(value.slice(6)));
    } else if (value === "at" || value === "from") {
      if (linked) setRange(linked);
      return;
    }
    resume();
  }, [linked, resume]);

  const openFilter = useCallback(() => {
    setFilterOpen(true);
    setOptionsOpen(false);
    requestAnimationFrame(() => filterInputRef.current?.focus());
  }, []);
  const closeFilter = useCallback(() => {
    setFilterOpen(false);
    setQueryText("");
    setMatchLine(undefined);
    scrollRef.current?.focus({ preventScroll: true });
  }, []);

  // Without a run before, p asks for it all the same, and the notes say there is none.
  const togglePrevious = useCallback(() => {
    if (!hasPrevious) setRunChoice((c) => (c === "previous" ? "current" : "previous"));
    else setRunChoice(showPrevious ? "current" : "previous");
  }, [hasPrevious, showPrevious]);

  // The keys, while the focus is inside the viewer and not in a field.
  const onKeyDown = useCallback((e: ReactKeyboardEvent) => {
    const target = e.target as HTMLElement;
    const inField = !!target.closest("input, textarea, select, [contenteditable='true']");
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "s") {
      e.preventDefault();
      e.stopPropagation();
      download();
      return;
    }
    if (inField || mod || e.altKey) return;
    const key = e.key;
    const act = (fn: () => void) => {
      e.preventDefault();
      e.stopPropagation();
      fn();
    };
    if (key === "/") act(openFilter);
    // Without anything to find, n is the page's (namespaces).
    else if (key === "n" && filter?.finds) act(() => goToMatch(1));
    else if (key === "N" && filter?.finds) act(() => goToMatch(-1));
    else if (key === "s") act(() => (follow ? pause() : resume()));
    else if (key === "w") act(toggleLogWrap);
    else if (key === "t") act(toggleLogTimes);
    else if (key === "j") act(toggleLogJson);
    else if (key === "f") act(() => setFullscreen((v) => !v));
    else if (key === "c") act(copyAll);
    else if (key === "p") act(togglePrevious);
    else if (key === "G") act(resume);
    else if (key === "g") act(() => { pause(); virtualizer.scrollToIndex(0, { align: "start" }); });
    else if (/^[0-5]$/.test(key)) {
      const preset = key === "0" ? undefined : SINCE_PRESETS[Number(key) - 1];
      act(() => chooseRange(preset ? `since:${preset.value}` : `tail:${lastTail}`));
    } else if (key === "Escape") {
      if (queryText || filterOpen) act(closeFilter);
      else if (fullscreen) act(() => setFullscreen(false));
    } else if (key === "ArrowUp" || key === "PageUp" || key === "Home" || (key === " " && e.shiftKey)) {
      markUser();
      if (canScrollUp()) pause();
    } else if (key === "ArrowDown" || key === "PageDown" || key === " " || key === "End") {
      markUser();
    }
  }, [download, openFilter, goToMatch, filter, follow, pause, resume, copyAll, togglePrevious, virtualizer, chooseRange, lastTail, queryText, filterOpen, closeFilter, fullscreen, markUser]);

  // On an object's Logs tab a click on the tab leaves the focus there (the
  // tabs keep their arrow and number keys), and the page's s is its shell or
  // Scale: while the focus is on the page's own tab bar (the one whose tab
  // labels the viewer's panel) or nowhere, the first viewer shown takes the
  // letter keys and / it has a use for before the page does. Not in the
  // dock nor beside a list, whose keys stay with them, nor from the dock's
  // tab bar.
  const keysRef = useLatest(onKeyDown);
  useEffect(() => {
    if (docked) return;
    const onPageKey = (e: KeyboardEvent) => {
      const root = rootRef.current;
      if (!root || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || !VIEWER_KEYS.has(e.key)) return;
      const at = document.activeElement;
      if (at && at !== document.body && !onOwnTabBar(at, root)) return;
      if (root.closest("[data-detail-pane]") || modalDialogOpen() || !isShown(root)) return;
      if ([...document.querySelectorAll("[data-log-viewer]")].find(isShown) !== root) return;
      keysRef.current(e as unknown as ReactKeyboardEvent);
    };
    window.addEventListener("keydown", onPageKey, true);
    return () => window.removeEventListener("keydown", onPageKey, true);
  }, [docked, keysRef]);

  // ⌘F opens the filter of the viewer with the focus, or else of the first one on the page.
  useEffect(() => {
    const onFind = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "f") return;
      const root = rootRef.current;
      const shown = (el: Element) => (typeof el.checkVisibility === "function" ? el.checkVisibility() : (el as HTMLElement).offsetParent !== null);
      if (!root || !shown(root)) return;
      const focused = document.activeElement?.closest("[data-log-viewer]");
      const first = [...document.querySelectorAll("[data-log-viewer]")].find(shown);
      if (focused ? focused !== root : docked || first !== root) return;
      e.preventDefault();
      openFilter();
    };
    window.addEventListener("keydown", onFind);
    return () => window.removeEventListener("keydown", onFind);
  }, [openFilter, docked]);

  // Opened from the keyboard (l on a list), the logs take the keys at once;
  // in the dock (Shift+L) and in the pane beside a list the list keeps them,
  // so there j and k go on to the next object's logs.
  useEffect(() => {
    if (docked || !takeFocus || rootRef.current?.closest("[data-detail-pane]")) return;
    if (document.activeElement === document.body) scrollRef.current?.focus({ preventScroll: true });
  }, [docked, takeFocus]);

  // Full screen puts the viewer in the browser's top layer (a manual
  // popover), above the top bar and every stacking context of the page,
  // without moving it in the page, so nothing reconnects.
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!fullscreen || !el || typeof el.showPopover !== "function") return;
    el.setAttribute("popover", "manual");
    el.showPopover();
    return () => {
      if (el.matches(":popover-open")) el.hidePopover();
      el.removeAttribute("popover");
    };
  }, [fullscreen]);

  // Full screen takes the keyboard. Safari and Firefox on a Mac don't focus
  // a clicked button, so after a click on Full screen the focus stayed on the
  // page around the viewer, where Esc went up to the list. Esc ends it from
  // wherever the focus is, unless something there took the press, and Tab
  // goes round the viewer's controls rather than on to the page it covers.
  useEffect(() => {
    if (!fullscreen) return;
    if (!rootRef.current?.contains(document.activeElement)) scrollRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      const root = rootRef.current;
      if (e.key === "Tab") {
        const target = e.target instanceof Node ? e.target : null;
        if (root && target && (root.contains(target) || target.contains(root))) keepTabIn(root, e);
        return;
      }
      if (e.key !== "Escape" || e.defaultPrevented || modalDialogOpen()) return;
      e.preventDefault();
      setFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen]);

  // While reconnecting, the countdown ticks.
  const retrying = statuses.find((s) => s.phase === "retrying" && s.lost);
  const retryAt = retrying?.retryAt;
  const [secondsLeft, setSecondsLeft] = useState<number>();
  useEffect(() => {
    if (!retryAt) return;
    const timer = setInterval(() => setSecondsLeft(Math.max(0, Math.ceil((retryAt - Date.now()) / 1000))), 250);
    return () => clearInterval(timer);
  }, [retryAt]);

  // Notes about runs: a container waiting to restart, the run before shown.
  const runNotes = useMemo(() => {
    const notes = runs.filter((r) => r.run.stopped && (r.run.currentIsStopped || showPrevious || r.run.preferPrevious)).map((r) => {
      const stopped = r.run.stopped!;
      const params = { age: formatAge(stopped.finishedAt ?? ""), why: stopReason(stopped) };
      const text = r.run.currentIsStopped
        ? t(r.run.waiting ? "logViewer.run.waiting" : "logViewer.run.finished", params)
        : showPrevious
          ? t("logViewer.run.showingPrevious", params)
          : t("logViewer.run.restartedRecently", params);
      const who = runs.length > 1 ? (multiPod ? `${tags.get(r.pod) ?? r.pod}/${r.container}` : r.container) : undefined;
      return { key: `${r.pod}/${r.container}`, who, text };
    });
    // The run before was asked for (a link, p) and no container shown has
    // stopped: what shows is the current run, and the note says so.
    if (runChoice === "previous" && !hasPrevious && runs.length > 0 && !runs.some((r) => r.run.stopped)) {
      notes.push({ key: "no-earlier", who: undefined, text: t("logViewer.run.noEarlier") });
    }
    return notes;
  }, [runs, showPrevious, multiPod, tags, runChoice, hasPrevious]);

  const levelOptions = [
    { value: "all", label: t("logViewer.allLevels") },
    ...LEVELS.map((l) => ({ value: l, label: l })),
  ];
  const rangeOptions = [
    ...TAIL_CHOICES.map((n) => ({ value: `tail:${n}`, label: n === 0 ? t("logViewer.allLines") : t("logViewer.lastLines", { count: n }) })),
    ...SINCE_PRESETS.map((p) => ({ value: `since:${p.value}`, label: SINCE_LABEL[p.value]?.() ?? p.value })),
    ...(linked?.kind === "at" ? [{ value: "at", label: t("logViewer.aroundTime", { time: formatLogTime(linked.time, { hour12 }) }) }] : []),
    ...(linked?.kind === "from" ? [{ value: "from", label: t("logViewer.sinceTime", { time: formatLogTime(linked.time, { hour12 }) }) }] : []),
  ];
  const containerOptions = [
    ...(containers.length > 1 ? [{ value: ALL_CONTAINERS, label: t("logViewer.allContainers") }] : []),
    ...containers.map((c) => ({ value: c, label: initContainers.has(c) ? t("logViewer.init", { c }) : c })),
  ];

  const containerSelect = !lockContainer && containers.length > 1 && (
    <Select
      value={container}
      onChange={(v) => { setChosenContainer(v); setRunChoice(undefined); }}
      className="h-8 py-0 pl-2 pr-7 text-xs @3xl/logs:h-7"
      aria-label={t("logViewer.selectContainer")}
      options={containerOptions}
    />
  );
  const runToggle = hasPrevious && (
    <div className="flex items-center gap-px rounded-md bg-surface-inset p-px" role="group" aria-label={t("logViewer.run.label")}>
      {(["current", "previous"] as const).map((r) => {
        const active = (r === "previous") === showPrevious;
        return (
          <button
            key={r}
            type="button"
            onClick={() => setRunChoice(r)}
            aria-pressed={active}
            title={t("logViewer.withKey", { label: r === "current" ? t("logViewer.run.current") : t("logViewer.run.previous"), key: "p" })}
            className={cn(
              "h-7 cursor-pointer rounded-[5px] px-2 text-xs font-medium transition-colors @3xl/logs:h-6",
              active ? "bg-surface-elevated text-content shadow-sm" : "text-content-tertiary hover:text-content-secondary",
            )}
          >
            {r === "current" ? t("logViewer.run.current") : t("logViewer.run.previous")}
          </button>
        );
      })}
    </div>
  );
  const rangeSelect = (
    <Select
      value={rangeValue(range)}
      onChange={chooseRange}
      className="h-8 w-auto py-0 pl-2 pr-7 text-xs @3xl/logs:h-7"
      aria-label={t("logViewer.timeRange")}
      title={t("logViewer.withKey", { label: t("logViewer.timeRange"), key: "0-5" })}
      options={rangeOptions}
    />
  );
  // The toolbar shows their names when it is wide; the Options panel always does.
  const viewToggles = (withName: "wide" | "always") => (
    <>
      <ToolButton icon={Clock} label={t("logViewer.labels.time")} keys="t" pressed={times} onClick={toggleLogTimes} withName={withName} />
      <ToolButton icon={WrapText} label={t("logViewer.labels.wrap")} keys="w" pressed={wrap} onClick={toggleLogWrap} withName={withName} />
      <ToolButton icon={Braces} label={t("logViewer.labels.json")} keys="j" pressed={expandJson} onClick={toggleLogJson} withName={withName} />
    </>
  );
  const actions = (withName: "wide" | "always") => (
    <>
      <ToolButton icon={Search} label={t("logViewer.filter")} keys="/" pressed={filterOpen} onClick={() => (filterOpen ? closeFilter() : openFilter())} withName={withName} />
      <ToolButton icon={Copy} label={t("logViewer.copy")} keys="c" onClick={copyAll} disabled={visible.length === 0} withName={withName} />
      <ToolButton icon={Download} label={holdsAll ? t("logViewer.download") : downloadWholeLabel} keys={isMac ? "⌘S" : "Ctrl+S"} onClick={download} disabled={visible.length === 0 || downloading} withName={withName} />
    </>
  );
  const followButton = (
    <ToolButton
      icon={follow ? Pause : Play}
      label={t("logViewer.labels.follow")}
      keys="s"
      pressed={follow}
      onClick={() => (follow ? pause() : resume())}
      withName="always"
    />
  );
  const fullscreenButton = (
    <ToolButton
      icon={fullscreen ? Minimize2 : Maximize2}
      label={fullscreen ? t("logViewer.exitFullScreen") : t("logViewer.fullScreen")}
      keys="f"
      pressed={fullscreen}
      onClick={() => setFullscreen((v) => !v)}
      withName="never"
    />
  );

  const emptyText = lines.length > 0
    ? (filter ? t("logViewer.noMatches", { query: queryText }) : t("logViewer.noLevelLines", { level: levelFilter }))
    : range.kind === "tail" ? t("logViewer.noLogOutput") : t("logViewer.noLinesInRange");

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- the keys act on the log area and toolbar inside, which take focus themselves
    <div
      ref={rootRef}
      data-log-viewer=""
      {...{ [OWN_KEYS]: "" }}
      // Over the page in full screen (detailKeys), and a click in it keeps the focus in it.
      data-covers-page={fullscreen ? "" : undefined}
      tabIndex={fullscreen ? -1 : undefined}
      onKeyDown={onKeyDown}
      className={cn(
        "@container/logs kg-card-flat relative flex flex-col overflow-hidden p-0",
        fullscreen ? "fixed inset-0 z-[60] m-0 h-dvh max-h-none w-screen max-w-none rounded-none border-0" : "h-full",
      )}
    >
      {/* What and how: the name, live or not, and the counts. */}
      <div className="flex min-w-0 shrink-0 items-center gap-2 whitespace-nowrap border-b border-border bg-surface-elevated px-3 py-1 font-mono text-xs">
        <span
          className={cn("inline-block size-1.5 shrink-0 rounded-full", following ? "animate-pulse-dot bg-status-success" : dropped ? "bg-status-warning" : "bg-content-tertiary")}
          aria-hidden="true"
        />
        <span className="min-w-0 truncate text-content-secondary">
          <span className="font-medium">{label ?? podNames[0]}</span>
          {multiPod && <span className="text-content-tertiary"> {t("logViewer.podCount", { count: podNames.length })}</span>}
          {!multiContainer && container && container !== ALL_CONTAINERS && <span className="text-content-tertiary"> / {container}</span>}
          {multiContainer && <span className="text-content-tertiary"> {t("logViewer.containerCount", { count: shown.length })}</span>}
        </span>
        {showPrevious ? (
          <span className="shrink-0 rounded-sm bg-surface-inset px-1.5 py-px text-xs font-semibold text-content-secondary">{t("logViewer.run.previous")}</span>
        ) : following ? (
          <span className="shrink-0 rounded-sm bg-status-success-muted px-1.5 py-px text-xs font-semibold text-content-secondary">{t("logViewer.live")}</span>
        ) : retrying ? (
          <span className="shrink-0 rounded-sm bg-status-warning-muted px-1.5 py-px text-xs font-semibold text-status-warning">{t("logViewer.reconnecting")}</span>
        ) : null}
        <span className="shrink-0 tabular-nums text-content-tertiary">
          {visible.length < lines.length ? t("logViewer.lineCountOf", { count: visible.length, total: lines.length }) : t("logViewer.lineCount", { count: visible.length })}
        </span>
        {counts.errors > 0 && (
          <button
            type="button"
            onClick={() => setLevelFilter((l) => (l === "ERROR" ? "all" : "ERROR"))}
            aria-pressed={levelFilter === "ERROR"}
            className="flex shrink-0 items-center gap-1 rounded-sm bg-status-error-muted px-1.5 py-px font-medium tabular-nums text-status-error"
          >
            {t("logViewer.errorCount", { count: counts.errors })}
          </button>
        )}
        {counts.warnings > 0 && (
          <button
            type="button"
            onClick={() => setLevelFilter((l) => (l === "WARN" ? "all" : "WARN"))}
            aria-pressed={levelFilter === "WARN"}
            className="hidden shrink-0 items-center gap-1 rounded-sm bg-status-warning-muted px-1.5 py-px font-medium tabular-nums text-status-warning @md/logs:flex"
          >
            {t("logViewer.warningCount", { count: counts.warnings })}
          </button>
        )}
        <span className="ml-auto min-w-0 truncate text-content-secondary" role="status">{copyNote}</span>
        {fullscreen && (
          // On a phone the X alone, so the pod's name keeps its room.
          <button
            type="button"
            onClick={() => setFullscreen(false)}
            aria-label={t("logViewer.exitFullScreen")}
            title={t("logViewer.withKey", { label: t("logViewer.exitFullScreen"), key: "Esc" })}
            className="kg-btn h-7 shrink-0 gap-1 rounded-md px-2 text-xs"
          >
            <X className="size-3.5" aria-hidden="true" /><span className="hidden @md/logs:inline">{t("logViewer.exitFullScreen")}</span>
          </button>
        )}
      </div>

      {/* The controls: all in a row on a wide viewer; on a narrow one the
          level, Follow and full screen, and the rest under Options. */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border px-2 py-1 @3xl/logs:flex-wrap @3xl/logs:px-3" role="toolbar" aria-label={t("logViewer.logViewerControls")}>
        <div className="hidden items-center gap-1.5 @3xl/logs:flex">
          {containerSelect}
          {runToggle}
          <div className="flex items-center gap-px rounded-md bg-surface-inset p-px" role="group" aria-label={t("logViewer.level")}>
            {(["all", ...LEVELS] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setLevelFilter(lvl)}
                aria-pressed={levelFilter === lvl}
                className={cn(
                  "h-6 cursor-pointer rounded-[5px] px-2 text-xs font-semibold transition-colors",
                  levelFilter === lvl ? "bg-surface-elevated text-content shadow-sm" : "text-content-tertiary hover:text-content-secondary",
                )}
              >
                {lvl === "all" ? t("common.all") : <span className={levelFilter === lvl ? LEVEL_LABEL[lvl] : undefined}>{lvl}</span>}
              </button>
            ))}
          </div>
        </div>
        <Select
          value={levelFilter}
          onChange={(v) => setLevelFilter(v as LogLevel | "all")}
          wrapperClassName="@3xl/logs:hidden"
          className="h-8 py-0 pl-2 pr-7 text-xs"
          aria-label={t("logViewer.level")}
          options={levelOptions}
        />
        <div className="@3xl/logs:hidden">{followButton}</div>
        <div className="flex-1" />
        <div className="hidden items-center gap-1.5 @3xl/logs:flex">
          {rangeSelect}
          <div className="flex items-center gap-0.5 border-l border-border pl-1.5">{viewToggles("wide")}</div>
          <div className="flex items-center gap-0.5 border-l border-border pl-1.5">
            {actions("wide")}
            {followButton}
            {fullscreenButton}
          </div>
          {toolbarExtra}
        </div>
        <div className="flex items-center gap-1 @3xl/logs:hidden">
          {fullscreenButton}
          <button
            type="button"
            onClick={() => setOptionsOpen((o) => !o)}
            aria-expanded={optionsOpen}
            aria-controls={optionsOpen ? optionsId : undefined}
            className={cn("kg-btn h-8 gap-1 rounded-md px-2 text-xs", optionsOpen && "bg-accent-muted text-accent")}
          >
            <SlidersHorizontal className="size-3.5" aria-hidden="true" />{t("logViewer.options")}
          </button>
        </div>
      </div>
      {optionsOpen && (
        <div id={optionsId} className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-surface-inset/60 px-2 py-1.5 @3xl/logs:hidden">
          {containerSelect}
          {runToggle}
          {rangeSelect}
          <div className="flex flex-wrap items-center gap-1">{viewToggles("always")}</div>
          <div className="flex flex-wrap items-center gap-1">{actions("always")}</div>
          {toolbarExtra}
        </div>
      )}

      {filterOpen && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border bg-surface-inset/60 px-3 py-1">
          <Search className="size-3 shrink-0 text-content-tertiary" aria-hidden="true" />
          <input
            ref={filterInputRef}
            type="text"
            value={queryText}
            onChange={(e) => { setQueryText(e.target.value); setMatchLine(undefined); }}
            placeholder={t("logViewer.filterPlaceholder")}
            aria-label={t("logViewer.filterLogs")}
            aria-describedby={filter && !filter.regex ? `${optionsId}-text` : undefined}
            className="min-w-0 flex-1 bg-transparent font-mono text-xs text-content placeholder:text-content-tertiary focus-visible:outline-none"
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); goToMatch(e.shiftKey ? -1 : 1); }
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                if (queryText) scrollRef.current?.focus({ preventScroll: true });
                else closeFilter();
              }
            }}
          />
          {filter && !filter.regex && (
            <span id={`${optionsId}-text`} className="hidden shrink-0 text-xs text-content-tertiary @md/logs:inline">{t("logViewer.matchingAsText")}</span>
          )}
          {filter?.hiding && <span className="shrink-0 text-xs tabular-nums text-content-tertiary">{t("logViewer.hiddenCount", { count: hiddenCount })}</span>}
          {filter?.finds && (
            <span className="shrink-0 font-mono text-xs tabular-nums text-content-tertiary" aria-live="polite">
              {matches.length > 0 ? (matchIdx >= 0 ? `${matchIdx + 1}/${matches.length}` : String(matches.length)) : "0"}
            </span>
          )}
          <button type="button" onClick={() => goToMatch(-1)} className="kg-btn-ghost size-6 shrink-0 justify-center p-0" title={t("logViewer.previousMatch")} aria-label={t("logViewer.previousMatch")} disabled={matches.length === 0}>
            <ChevronUp className="size-3.5" aria-hidden="true" />
          </button>
          <button type="button" onClick={() => goToMatch(1)} className="kg-btn-ghost size-6 shrink-0 justify-center p-0" title={t("logViewer.nextMatch")} aria-label={t("logViewer.nextMatch")} disabled={matches.length === 0}>
            <ChevronDown className="size-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setOnlyMatching((v) => !v)}
            aria-pressed={onlyMatching}
            className={cn("kg-btn-ghost h-6 shrink-0 rounded px-1.5 text-xs", onlyMatching && "bg-accent-muted text-accent")}
          >
            {t("logViewer.onlyMatching")}
          </button>
          <button type="button" onClick={closeFilter} className="kg-btn-ghost size-6 shrink-0 justify-center p-0" aria-label={t("logViewer.closeFilter")}>
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* What the reader should know: which run, what failed, the connection. */}
      {(runNotes.length > 0 || (problems.length > 0 && lines.length > 0) || dropped || gaveUp || targetMissing || targetCut || !!keptNote || skippedLines > 0 || (unavailable.length > 0 && !demo)) && (
        <div className="max-h-28 shrink-0 space-y-0.5 overflow-y-auto border-b border-border bg-surface-inset/60 px-3 py-1.5 text-xs text-content-secondary" role="status">
          {runNotes.slice(0, 3).map((n) => (
            <p key={n.key}>{n.who && <span className="font-mono font-medium">{n.who}: </span>}{n.text}</p>
          ))}
          {runNotes.length > 3 && <p className="text-content-tertiary">{t("logViewer.moreNotes", { count: runNotes.length - 3 })}</p>}
          {lines.length > 0 && problems.map((p) => {
            const { text, detail, final } = problemText(p);
            return (
              <p key={`${p.pod}|${p.container}|${p.message}`} className="flex items-start gap-1.5" title={detail || undefined}>
                <AlertTriangle className={cn("mt-0.5 size-3 shrink-0", final ? "text-status-error" : "text-status-warning")} aria-hidden="true" />
                <span>{text}</span>
              </p>
            );
          })}
          {dropped && (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="flex items-center gap-1.5">
                <AlertTriangle className="size-3 shrink-0 text-status-warning" aria-hidden="true" />
                {dropped.phase !== "retrying"
                  ? t("logViewer.disconnected")
                  : secondsLeft != null && retryAt
                    ? t("logViewer.connectionLost", { seconds: secondsLeft })
                    : t("logViewer.connectionLostNow")}
              </span>
              <button type="button" onClick={stream.reconnect} className="kg-btn h-6 gap-1 rounded-md px-2 text-xs">
                <RefreshCw className="size-3" aria-hidden="true" />{t("logViewer.reconnectNow")}
              </button>
            </p>
          )}
          {!dropped && gaveUp && (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>{t("logViewer.streamEnded")}</span>
              <button type="button" onClick={stream.reconnect} className="kg-btn h-6 gap-1 rounded-md px-2 text-xs">
                <RefreshCw className="size-3" aria-hidden="true" />{t("logViewer.reconnectNow")}
              </button>
            </p>
          )}
          {unavailable.length > 0 && !demo && <p>{t("logViewer.polling")}</p>}
          {targetMissing && range.kind === "at" && <p>{t("logViewer.noLineAfter", { time: formatLogTime(range.time, { hour12 }) })}</p>}
          {targetCut && <p>{t("logViewer.cutBeforeTime", { lines: query.maxLines, time: formatLogTime(lines[0]!.at, { hour12 }) })}</p>}
          {(keptNote || skippedLines > 0) && (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>
                {skippedLines > 0 && t("logViewer.skippedWhilePaused", { count: skippedLines, kept: stream.logs.length })}
                {skippedLines > 0 && keptNote && " "}
                {keptNote}
              </span>
              <button type="button" onClick={() => void downloadWhole()} disabled={downloading} className="kg-btn h-6 gap-1 rounded-md px-2 text-xs">
                <Download className="size-3" aria-hidden="true" />{downloadWholeLabel}
              </button>
            </p>
          )}
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={onScroll}
        onWheel={(e) => { markUser(); if (e.deltaY < 0 && canScrollUp()) pause(); }}
        onTouchStart={(e) => { markUser(1_000); touchY.current = e.touches[0]?.clientY ?? 0; }}
        onTouchMove={(e) => {
          markUser(1_000);
          const y = e.touches[0]?.clientY ?? 0;
          // A finger moving down scrolls up, to older lines.
          if (y > touchY.current + 4 && canScrollUp()) pause();
          touchY.current = y;
        }}
        onTouchEnd={() => markUser(1_500)}
        onPointerDown={() => { pointerDown.current = true; }}
        role="log"
        aria-live="off"
        aria-label={t("logViewer.logLines")}
        aria-busy={waitingForAnswer && lines.length === 0}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the log area takes focus so the keyboard can scroll it and use the viewer's keys (WCAG 2.1.1)
        tabIndex={0}
        className={cn("relative min-h-0 flex-1 overflow-y-auto font-mono text-xs leading-[1.125rem] focus-visible:outline-offset-[-2px]", !wrap && "overflow-x-auto")}
      >
        {visible.length === 0 && (
          <div className="flex h-full min-h-32 items-center justify-center p-6 text-center font-sans text-xs text-content-tertiary">
            {problems.length > 0 && lines.length === 0 ? (
              <div className="max-w-md space-y-1.5">
                {problems.slice(0, 3).map((p) => {
                  const { text, detail } = problemText(p);
                  return (
                    <div key={`${p.pod}|${p.container}|${p.message}`}>
                      <p className="text-sm font-medium text-content">{text}</p>
                      {detail && <p className="mt-0.5 break-words font-mono text-xs">{detail}</p>}
                    </div>
                  );
                })}
              </div>
            ) : waitingForAnswer || (following && lines.length === 0) ? (
              <span className="flex items-center gap-2">
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                {connecting ? t("logViewer.connecting") : waitingForAnswer ? t("logViewer.loadingLogs") : t("logViewer.waitingForLines")}
              </span>
            ) : (
              <span className="space-y-2">
                <span className="block">{emptyText}</span>
                {lines.length > 0 && (
                  <button type="button" className="kg-btn h-7 px-2 text-xs" onClick={() => { setLevelFilter("all"); setOnlyMatching(false); }}>
                    {t("logViewer.showAllLines")}
                  </button>
                )}
              </span>
            )}
          </div>
        )}
        {visible.length > 0 && (
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualizer.getVirtualItems().map((item) => {
              const line = lines[visible[item.index]!];
              if (!line) return null;
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  style={{ position: "absolute", top: 0, left: 0, width: wrap ? "100%" : undefined, minWidth: "100%", transform: `translateY(${item.start}px)` }}
                >
                  <LogRow
                    line={line}
                    n={numberFrom + visible[item.index]! + 1}
                    look={look}
                    tag={tagOf(line)}
                    tagColor={tagColorOf(line)}
                    filter={filter}
                    current={matchIdx >= 0 && matches[matchIdx] === item.index}
                    target={targetLine === line.id}
                    copied={copiedLine === line.id}
                    onCopy={copyLine}
                    href={address?.lineHref(line.at)}
                    onLink={copyLineLink}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>

      {!follow && visible.length > 0 && (
        <button
          type="button"
          // The button goes as the viewer follows again; the focus stays in the viewer, with its keys.
          onClick={() => {
            resume();
            scrollRef.current?.focus({ preventScroll: true });
          }}
          className="kg-btn absolute bottom-3 right-3 flex animate-fade-in items-center gap-1.5 rounded-full px-2.5 py-1.5 text-xs font-medium shadow-dropdown"
          title={t("logViewer.withKey", { label: t("logViewer.jumpToLatest"), key: "G" })}
        >
          <ArrowDown className="size-3" aria-hidden="true" />
          {newLinesText ?? t("logViewer.jumpToLatest")}
        </button>
      )}
    </div>
  );
}

export const LogViewer = memo(LogViewerBase);

export type { SourceStatus };
