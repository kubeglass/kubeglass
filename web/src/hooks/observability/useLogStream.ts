// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * useLogStream - pod logs streamed over WebSockets, from one or more sources.
 *
 * A source is a container of one pod, or of several pods of a workload; each
 * source has its own connection to /ws/logs. Their lines come back as one
 * list in time order, and each source says how its stream is doing:
 * connecting, open, ended, reconnecting, or unavailable when WebSockets
 * can't connect at all (the viewer then reads the logs over HTTP). Errors
 * the server reports, such as a deleted pod or a container that hasn't
 * started, are kept per source so the viewer can say what happened.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { checkConnectionSoon } from "@/hooks/cluster/useHealthCheck";
import { type AnsiSpan, splitAnsi } from "@/lib/ansi";
import { isDemoMode } from "@/lib/api";
import { jsonLevel, lineLevel, tryParseJson } from "@/lib/log-utils";
import { WS_CLOSE_KUBECONFIG_CHANGED, wsRefusal, wsUrl } from "@/lib/ws-url";
import { useAppStore } from "@/stores/appStore";

/** Shape of a single log entry as received from the backend WebSocket. */
interface BackendLogEntry {
  timestamp?: string;
  level?: string;
  line?: string;
  isJSON?: boolean;
  structured?: unknown;
  podName?: string;
  containerName?: string;
  /** Set for a line the server cut at its limit (internal/ws LineCut). */
  cut?: LineCut;
}

/** How much of a long line an entry holds: its first kept bytes of full. */
export interface LineCut {
  kept: number;
  full: number;
}

export type LogLevel = "ERROR" | "WARN" | "INFO" | "DEBUG";

/** A single parsed log entry from the stream. */
export interface StreamLogEntry {
  /** Unique number for React keys; also orders lines written at the same time. */
  id: number;
  /** When the line was written (the Kubernetes timestamp), in ms since the epoch. */
  at: number;
  /** Severity: the one the line declares, else the words in it, else INFO. */
  level: LogLevel;
  /** Whether the line said its level, so a viewer can leave INFO unlabeled for lines that said nothing. */
  levelKnown: boolean;
  /** The line as the container wrote it, without ANSI escape codes. */
  message: string;
  /** Where its colors go in message, from the ANSI codes the program wrote (lib/ansi). */
  spans?: AnsiSpan[];
  /** Whether the line is a JSON object. */
  isJson: boolean;
  /** The parsed JSON object when {@link isJson} is true. */
  parsed?: unknown;
  /** Source pod name. */
  podName?: string;
  /** Source container name. */
  containerName?: string;
  /** Set when the line was longer than the server sends: message is its start. */
  cut?: LineCut;
}

/** Where lines come from: a container of one pod, or of several pods (comma-separated) on one connection. */
export interface LogSource {
  pods: string;
  container?: string;
  /** Keep the stream open for new lines; off for a container that has stopped. */
  follow: boolean;
}

export type StreamPhase = "connecting" | "open" | "retrying" | "ended" | "unavailable";

/** An error the server reported for a pod's stream. */
export interface StreamProblem {
  pod?: string;
  container?: string;
  message: string;
  /** The server's code for a note it leaves the UI to word (LogErrorKind's history ones). */
  code?: string;
}

/** How one source's stream is doing. */
export interface SourceStatus {
  source: LogSource;
  phase: StreamPhase;
  /** When the next attempt starts, while reconnecting. */
  retryAt?: number;
  /** The connection dropped, as opposed to the server ending the stream. */
  lost: boolean;
  /** The latest error per pod. */
  problems: StreamProblem[];
  /** Whether anything came back yet: a line, an error, or the end of the stream. */
  answered: boolean;
}

interface UseLogStreamOptions {
  namespace: string;
  sources: readonly LogSource[];
  /** Lines of history to start with; 0 for the whole log (the server sends at most 50,000). */
  tailLines?: number;
  previous?: boolean;
  /** RFC3339 timestamp - only return logs after this time. */
  sinceTime?: string;
  enabled?: boolean;
  maxLines?: number;
  /** The cluster to read when it isn't the one the app shows (a dock tab's own); cluster= on the socket. */
  cluster?: string;
}

interface UseLogStreamResult {
  /** Every source's lines, oldest first. */
  logs: StreamLogEntry[];
  /**
   * How many lines came since the streams started, those the buffer no
   * longer holds too: received - logs.length went out of it, the oldest
   * first, past maxLines.
   */
  received: number;
  /** One per source, in the order of the sources. */
  statuses: SourceStatus[];
  /** Connect the sources again that lost their connection or gave up. */
  reconnect: () => void;
}

const MAX_DEFAULT_LINES = 3_000;

/**
 * Debounce delay (ms) before opening the sockets when the options change, so
 * props that settle in quick succession don't open throwaway connections.
 */
const WS_CONNECT_DEBOUNCE_MS = 100;

/** How often lines reach the view while the tab is in the background, where animation frames stop. */
const HIDDEN_FLUSH_MS = 1_000;

/** Reconnects after a stream ends or drops, with the wait doubling up to 30 s, before giving up. */
const MAX_RECONNECT = 10;

/** Connections that fail before they ever open, after which WebSockets count as unavailable. */
const FAILED_OPENS = 2;

/**
 * What a stream error means, from the server's code or message. capped: a
 * read that doesn't follow stopped after the server's limit for earlier
 * lines; historyCut: a follow stream left out the earlier lines past it
 * and goes on with the new ones; clusterDown: a broken stream waits for
 * its cluster to answer before it reconnects.
 */
export type LogErrorKind = "gone" | "forbidden" | "notStarted" | "noPrevious" | "noContainer" | "capped" | "historyCut" | "clusterDown" | "gaveUp" | "other";

/** The server's codes for the notes it leaves the UI to word (internal/ws logNote*). */
const NOTE_CODES: Record<string, LogErrorKind> = { history_capped: "capped", history_cut: "historyCut", cluster_unreachable: "clusterDown" };

/** The server's note that a stream which waited for its cluster is open again: it takes clusterDown back. */
const CLUSTER_BACK = "cluster_reachable";

/** Notes that stay while the pod writes, unlike errors, which its next line clears. */
const LASTING_NOTES = new Set<LogErrorKind>(["historyCut"]);

/** Errors after which the pod is not asked for again. */
const FINAL_ERRORS = new Set<LogErrorKind>(["gone", "forbidden", "noPrevious", "noContainer"]);

/**
 * What a log stream error says: its kind, the Kubernetes message without the
 * server's prefixes, and for a container that hasn't started, why
 * (ContainerCreating, PodInitializing).
 */
export function classifyLogError(message: string, code?: string): { kind: LogErrorKind; detail: string; reason?: string } {
  const noted = code ? NOTE_CODES[code] : undefined;
  if (noted) return { kind: noted, detail: "" };
  const detail = message
    .replace(/^Log stream stopped \(non-retriable\):\s*/i, "")
    .replace(/^failed to open log stream for pod \S+:\s*/i, "")
    .trim();
  if (/previous terminated container .* not found/i.test(detail)) return { kind: "noPrevious", detail };
  if (/\bpods? "[^"]*" not found/i.test(detail)) return { kind: "gone", detail };
  if (/forbidden|unauthorized/i.test(detail)) return { kind: "forbidden", detail };
  const waiting = /is waiting to start:?\s*([A-Za-z]+)?/i.exec(detail) ?? /\b(ContainerCreating|PodInitializing)\b/.exec(detail);
  if (waiting) return { kind: "notStarted", detail, reason: waiting[1] };
  if (/is not valid for pod/i.test(detail)) return { kind: "noContainer", detail };
  if (/data volume limit/i.test(detail)) return { kind: "capped", detail };
  if (/reconnect attempts/i.test(detail)) return { kind: "gaveUp", detail };
  return { kind: "other", detail };
}

/** Lines in the order they were written, then as they arrived. */
function byTime(a: StreamLogEntry, b: StreamLogEntry): number {
  return a.at - b.at || a.id - b.id;
}

/**
 * Adds a batch of lines to lines already in time order, keeping the order:
 * the batch is usually all newer and goes at the end; lines from a slower
 * container or pod are merged in where they belong. Keeps the newest max.
 */
export function mergeByTime(prev: readonly StreamLogEntry[], batch: readonly StreamLogEntry[], max: number): StreamLogEntry[] {
  if (batch.length === 0) return prev.length > max ? prev.slice(prev.length - max) : [...prev];
  const sorted = [...batch].sort(byTime);
  const first = sorted[0]!;
  const last = prev[prev.length - 1];
  let out: StreamLogEntry[];
  if (!last || byTime(last, first) <= 0) {
    out = prev.concat(sorted);
  } else {
    // The first line of the existing ones that comes after the batch's first.
    let lo = 0;
    let hi = prev.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (byTime(prev[mid]!, first) <= 0) lo = mid + 1;
      else hi = mid;
    }
    const tail = prev.slice(lo);
    const merged: StreamLogEntry[] = [];
    let i = 0;
    let j = 0;
    while (i < tail.length && j < sorted.length) merged.push(byTime(tail[i]!, sorted[j]!) <= 0 ? tail[i++]! : sorted[j++]!);
    while (i < tail.length) merged.push(tail[i++]!);
    while (j < sorted.length) merged.push(sorted[j++]!);
    out = prev.slice(0, lo).concat(merged);
  }
  return out.length > max ? out.slice(out.length - max) : out;
}

/** Ids for lines, unique across viewers and the HTTP fallback. */
let nextLineId = 0;
export function nextLogLineId(): number {
  return nextLineId++;
}

/**
 * The most line text a viewer keeps, in characters. A viewer keeps a number
 * of lines, and lines the server cut at 256 KiB could add up to gigabytes
 * at that number; past this the oldest go.
 */
export const MAX_LOG_TEXT = 32 * 1024 * 1024;

/** The newest of lines whose text fits in max characters. */
export function withinText(lines: StreamLogEntry[], max = MAX_LOG_TEXT): StreamLogEntry[] {
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    total += lines[i]!.message.length;
    if (total > max) return lines.slice(i + 1);
  }
  return lines;
}

/** A stream entry for a line the backend sent. */
function toEntry(e: BackendLogEntry, source: LogSource): StreamLogEntry {
  // Color codes are drawn, not shown, and the level, the filter and copy read the text.
  const { text, spans } = splitAnsi(e.line ?? "");
  const parsedAt = e.timestamp ? Date.parse(e.timestamp) : NaN;
  const { isJson, parsed } = e.isJSON && e.structured ? { isJson: true, parsed: e.structured } : tryParseJson(text);
  const declared = isJson ? jsonLevel(parsed) : undefined;
  const { level, known } = declared ? { level: declared, known: true } : lineLevel(text);
  return {
    id: nextLogLineId(),
    // A line without a time (an older server) goes where it arrived.
    at: Number.isNaN(parsedAt) ? Date.now() : parsedAt,
    level,
    levelKnown: known,
    message: text,
    ...(spans && { spans }),
    isJson,
    parsed,
    podName: e.podName || (source.pods.includes(",") ? undefined : source.pods),
    containerName: e.containerName || source.container,
    ...(e.cut && { cut: e.cut }),
  };
}

/**
 * The lines shown so far, per pod and container ("pod|container"): the newest
 * one's time and those of its last second. The streams of one viewer share
 * them, so a stream opened for a pod another stream already showed (the
 * sources changed in a rollout) skips the lines on screen.
 */
interface SeenLines {
  last: Map<string, number>;
  recent: Map<string, Map<string, number>>;
}

interface SocketOptions {
  namespace: string;
  source: LogSource;
  tailLines: number;
  previous: boolean;
  sinceTime?: string;
  cluster?: string;
  seen: SeenLines;
  onLines: (lines: StreamLogEntry[]) => void;
  onStatus: (status: SourceStatus) => void;
}

/** One source's connection: opens, reads, reconnects with backoff, and reports. */
class LogSocket {
  private ws: WebSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private everOpened = false;
  private failedOpens = 0;
  private stopped = false;
  /** Pods the server said not to ask for again (deleted, not allowed). */
  private dropped = new Set<string>();
  // Reconnects ask for lines since the last one received. The API server
  // takes sinceTime in whole seconds, so lines from that second come again;
  // o.seen remembers what was shown to drop them. Per pod: one stream can
  // carry several pods, whose clocks and timing differ.
  private received = false;
  status: SourceStatus;

  constructor(private readonly o: SocketOptions) {
    this.status = { source: o.source, phase: "connecting", lost: false, problems: [], answered: false };
  }

  start() {
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onmessage = null;
      this.ws.close();
      this.ws = null;
    }
  }

  /** Connect again now, after the connection dropped or the stream gave up. */
  reconnect() {
    if (this.stopped || this.ws) return;
    if (this.status.phase !== "retrying" && !(this.status.phase === "ended" && this.o.source.follow)) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.attempts = 0;
    this.connect();
  }

  private set(patch: Partial<SourceStatus>) {
    this.status = { ...this.status, ...patch };
    this.o.onStatus(this.status);
  }

  /** The pods still worth asking for. */
  private pods(): string {
    return this.o.source.pods.split(",").filter((p) => p && !this.dropped.has(p)).join(",");
  }

  /** Where a line's pod and container are kept in o.seen. */
  private seenKey(pod: string | undefined, container: string | undefined): string {
    const { source } = this.o;
    return `${pod || (source.pods.includes(",") ? "" : source.pods)}|${container || source.container || ""}`;
  }

  /** False for a line already shown, which a reconnect (or another stream of the pod) sends again. */
  private isNewLine(timestamp: string | undefined, line: string, pod?: string, container?: string): boolean {
    const ms = timestamp ? Date.parse(timestamp) : NaN;
    if (Number.isNaN(ms)) return true;
    const { last: lastOf, recent: recentOf } = this.o.seen;
    const at = this.seenKey(pod, container);
    const key = `${timestamp}|${line}`;
    let recent = recentOf.get(at);
    if (!recent) recentOf.set(at, (recent = new Map<string, number>()));
    const last = lastOf.get(at) ?? 0;
    if (ms < last - 1000 || recent.has(key)) return false;
    if (ms > last) {
      lastOf.set(at, ms);
      for (const [k, t] of recent) if (t < ms - 1000) recent.delete(k);
    }
    recent.set(key, ms);
    return true;
  }

  private connect() {
    if (this.stopped) return;
    const podName = this.pods();
    if (!podName) {
      this.set({ phase: "ended", retryAt: undefined, answered: true });
      return;
    }
    const { namespace, source, tailLines, previous, sinceTime, cluster } = this.o;
    const containerName = source.container;
    const follow = source.follow;
    this.set({ phase: "connecting", retryAt: undefined });

    const params = new URLSearchParams();
    params.set("namespace", namespace);
    params.set("pod", podName);
    if (containerName) params.set("container", containerName);
    params.set("follow", follow ? "true" : "false");
    if (previous) params.set("previous", "true");
    // This stream's pods (and container, or any: without one the server picks it).
    const mine = new Set(podName.split(","));
    const lasts = [...this.o.seen.last].flatMap(([k, ms]) => {
      const [pod = "", c = ""] = k.split("|");
      return mine.has(pod) && (!containerName || c === containerName) ? [ms] : [];
    });
    if (this.received && lasts.length > 0) {
      // A reconnect: everything since the last line shown, from the pod
      // that is furthest behind.
      params.set("tailLines", "-1");
      params.set("sinceTime", new Date(Math.min(...lasts)).toISOString());
    } else {
      // 0 means the whole log; the server sends at most its last 50,000 lines.
      params.set("tailLines", tailLines > 0 ? String(tailLines) : "-1");
      if (sinceTime) params.set("sinceTime", sinceTime);
    }

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl("/ws/logs", params, { cluster }));
    } catch {
      /* WebSocket constructor failed - the viewer reads the logs over HTTP */
      this.set({ phase: "unavailable", answered: true });
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.everOpened = true;
      this.failedOpens = 0;
      this.set({ phase: "open", lost: false });
    };
    ws.onmessage = (event: MessageEvent) => this.receive(event);
    ws.onclose = (event: CloseEvent) => this.closed(event);
    // onclose follows onerror and decides what to do.
    ws.onerror = () => {};
  }

  private receive(event: MessageEvent) {
    const raw = typeof event.data === "string" ? event.data : "";
    let data: { type?: string; payload?: unknown };
    try {
      data = JSON.parse(raw) as { type?: string; payload?: unknown };
    } catch {
      /* Not an envelope: a plain-text line from an older server */
      if (raw.trim()) this.lines([{ line: raw }]);
      return;
    }
    const payload = typeof data.payload === "string" ? safeParse(data.payload) : data.payload;
    if (data.type === "log_stream" || data.type === "log_entry") {
      this.lines([payload as BackendLogEntry]);
    } else if (data.type === "log_history") {
      this.lines((payload as { entries?: BackendLogEntry[] } | undefined)?.entries ?? []);
    } else if (data.type === "error") {
      // The server sends {pod, container, error}; older servers a string.
      const p = payload as { pod?: string; container?: string; error?: unknown; code?: string } | string | undefined;
      const message = typeof p === "string" ? p : typeof p?.error === "string" ? p.error : "";
      const pod = typeof p === "object" ? p.pod : undefined;
      const code = typeof p === "object" && typeof p.code === "string" ? p.code : undefined;
      if (code === CLUSTER_BACK) {
        const problems = this.status.problems.filter((x) => x.pod !== pod || classifyLogError(x.message, x.code).kind !== "clusterDown");
        if (problems.length !== this.status.problems.length) this.set({ problems });
        return;
      }
      const problem: StreamProblem = { pod, container: typeof p === "object" ? p.container : undefined, message, ...(code && { code }) };
      if (pod && FINAL_ERRORS.has(classifyLogError(message, code).kind)) this.dropped.add(pod);
      const others = this.status.problems.filter((x) => x.pod !== pod);
      this.set({ problems: [...others, problem], answered: true });
    }
  }

  private lines(entries: BackendLogEntry[]) {
    const fresh: StreamLogEntry[] = [];
    for (const e of entries) {
      if (!e || !this.isNewLine(e.timestamp, e.line ?? "", e.podName, e.containerName)) continue;
      fresh.push(toEntry(e, this.o.source));
    }
    if (fresh.length === 0) return;
    this.received = true;
    // Lines flow again: a later drop starts its backoff from the beginning,
    // and a pod that writes again has no problem left to show.
    this.attempts = 0;
    const writing = new Set(fresh.map((l) => l.podName));
    const problems = this.status.problems.filter((p) => !p.pod || !writing.has(p.pod) || this.dropped.has(p.pod) || LASTING_NOTES.has(classifyLogError(p.message, p.code).kind));
    if (!this.status.answered || problems.length !== this.status.problems.length) this.set({ answered: true, problems });
    this.o.onLines(fresh);
  }

  private closed(event: CloseEvent) {
    this.ws = null;
    if (this.stopped) return;
    // Refused for naming another cluster than the session's: the app moves
    // to that one, and the hook opens the streams again there.
    const refusal = wsRefusal(event);
    if (refusal?.kind === "context") {
      this.set({ phase: "connecting", lost: false, retryAt: undefined });
      return;
    }
    // The sign-in ended, or the person signed out: the tab is on its way
    // to the sign-in page, and asking again would be refused.
    if (refusal?.kind === "signedOut" || refusal?.kind === "sessionEnded") {
      this.set({ phase: "ended", lost: false, retryAt: undefined, answered: true });
      return;
    }
    if (!this.everOpened) {
      this.failedOpens++;
      if (this.failedOpens >= FAILED_OPENS) {
        this.set({ phase: "unavailable", answered: true });
        return;
      }
    }
    // The cluster's kubeconfig entry changed and the server built its
    // clients again: open again on them, from the last line shown, without
    // calling the connection lost.
    if (event.code === WS_CLOSE_KUBECONFIG_CHANGED && this.everOpened && this.o.source.follow) {
      this.set({ phase: "connecting", lost: false, retryAt: undefined });
      this.timer = setTimeout(() => {
        this.timer = null;
        this.connect();
      }, 250 + 250 * Math.random());
      return;
    }
    // A stream that reads what is there ends when the server has sent it.
    if (!this.o.source.follow && this.everOpened) {
      this.set({ phase: "ended", lost: false, answered: true });
      return;
    }
    // The server closes with 1001 when the stream ends: the container
    // stopped or the pod went away. Anything else is a dropped connection,
    // maybe the server stopping: the connection is checked at once, and
    // once it is back the stream reconnects (useLogStream).
    const lost = this.everOpened && event.code !== 1000 && event.code !== 1001;
    if (lost) checkConnectionSoon();
    if (!this.pods() || this.attempts >= MAX_RECONNECT) {
      this.set({ phase: "ended", lost, retryAt: undefined, answered: true });
      return;
    }
    const base = Math.min(1000 * 2 ** this.attempts, 30_000);
    const delay = base + base * 0.1 * Math.random();
    this.attempts++;
    this.set({ phase: "retrying", lost, retryAt: Date.now() + delay });
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

const NO_LINES: StreamLogEntry[] = [];
const NO_STATUSES: SourceStatus[] = [];

/** The streams of one viewer while what they read stays the same (all but the sources). */
interface StreamRun {
  key: string;
  /** By source, as JSON. */
  sockets: Map<string, LogSocket>;
  /** Sockets waiting to connect. */
  timers: Map<string, ReturnType<typeof setTimeout>>;
  /** The sources' ids in their order, for the statuses. */
  order: string[];
  seen: SeenLines;
  statuses: () => SourceStatus[];
  onLines: (lines: StreamLogEntry[]) => void;
  onStatus: () => void;
}

/**
 * Streams the logs of every source in real time over WebSockets.
 *
 * @returns The lines in time order, a status per source, and `reconnect`.
 */
export function useLogStream({
  namespace,
  sources,
  tailLines = 500,
  previous = false,
  sinceTime,
  enabled = true,
  maxLines = MAX_DEFAULT_LINES,
  cluster,
}: UseLogStreamOptions): UseLogStreamResult {
  const demo = isDemoMode();
  // A stream follows the tab's cluster and identity (Act As).
  const context = useAppStore((s) => s.currentContext);
  const actAs = useAppStore((s) => (s.impersonation ? `${s.impersonation.user}\n${s.impersonation.groups.join(",")}` : ""));
  // Opened during a switch, a stream would name no cluster and be the
  // session's, which is moving: it starts when the switch ends.
  const switching = useAppStore((s) => s.isSwitchingContext);
  const streaming = enabled && !switching;
  // What every stream reads, with the containers; a change starts over with
  // no lines. Sources often arrive as a new array with the same contents, so
  // both are compared by value. Other pods of the same containers (a
  // rollout's) keep the lines and the streams that stay.
  const containers = [...new Set(sources.map((s) => s.container ?? ""))].sort();
  const key = JSON.stringify({ namespace, containers, tailLines, previous, sinceTime, enabled: streaming, context, actAs, cluster });
  const sourcesKey = JSON.stringify(sources);
  const [state, setState] = useState<{ key: string; logs: StreamLogEntry[]; statuses: SourceStatus[]; received: number }>({ key: "", logs: NO_LINES, statuses: NO_STATUSES, received: 0 });
  const runRef = useRef<StreamRun | null>(null);
  const socketsRef = useRef<LogSocket[]>([]);
  const maxLinesRef = useRef(maxLines);
  useEffect(() => {
    maxLinesRef.current = maxLines;
  }, [maxLines]);

  useEffect(() => {
    if (demo || !streaming || !namespace) return;
    let buffer: StreamLogEntry[] = [];
    let bufferText = 0;
    // Every line that came, those dropped before they reached the view too.
    let received = 0;
    let frame = 0;
    let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
    let scheduled = false;
    const run: StreamRun = {
      key,
      sockets: new Map(),
      timers: new Map(),
      order: [],
      seen: { last: new Map(), recent: new Map() },
      statuses: () => run.order.flatMap((k) => run.sockets.get(k)?.status ?? []),
      onLines: (lines) => {
        received += lines.length;
        buffer.push(...lines);
        // A background tab gets no animation frames, so the buffer would
        // keep every line until the tab is shown again (MBs a minute from a
        // busy pod). Past what the view keeps, the oldest go, as they would
        // at the flush.
        for (const l of lines) bufferText += l.message.length;
        if (buffer.length > 2 * maxLinesRef.current || bufferText > MAX_LOG_TEXT) {
          buffer = withinText(buffer.slice(-maxLinesRef.current));
          bufferText = buffer.reduce((n, l) => n + l.message.length, 0);
        }
        if (scheduled) return;
        scheduled = true;
        if (document.hidden) {
          hiddenTimer = setTimeout(flush, HIDDEN_FLUSH_MS);
        } else {
          frame = requestAnimationFrame(flush);
        }
      },
      // Each socket keeps its own status current; any change shows them all.
      onStatus: () => setState((prev) => ({ key, logs: prev.key === key ? prev.logs : NO_LINES, statuses: run.statuses(), received: prev.key === key ? prev.received : 0 })),
    };
    // Many lines arrive at once (the history); they reach React once a frame.
    const flush = () => {
      scheduled = false;
      cancelAnimationFrame(frame);
      clearTimeout(hiddenTimer);
      const batch = buffer;
      buffer = [];
      bufferText = 0;
      setState((prev) => ({
        key,
        logs: withinText(mergeByTime(prev.key === key ? prev.logs : NO_LINES, batch, maxLinesRef.current)),
        statuses: run.statuses(),
        received,
      }));
    };
    runRef.current = run;
    return () => {
      if (scheduled) {
        cancelAnimationFrame(frame);
        clearTimeout(hiddenTimer);
      }
      run.timers.forEach((t) => clearTimeout(t));
      run.sockets.forEach((s) => s.stop());
      runRef.current = null;
      socketsRef.current = [];
    };
    // key holds every input the sockets read but the sources.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, demo]);

  // The sources' streams: a source that stays keeps its connection, a new
  // one connects (after props that change together settle), a gone one stops.
  useEffect(() => {
    const run = runRef.current;
    if (!run || run.key !== key) return;
    const wanted = (JSON.parse(sourcesKey) as LogSource[]).map((source) => ({ source, id: JSON.stringify(source) }));
    const ids = new Set(wanted.map((w) => w.id));
    for (const [id, socket] of run.sockets) {
      if (ids.has(id)) continue;
      clearTimeout(run.timers.get(id));
      run.timers.delete(id);
      socket.stop();
      run.sockets.delete(id);
    }
    for (const { source, id } of wanted) {
      if (run.sockets.has(id)) continue;
      const socket = new LogSocket({ namespace, source, tailLines, previous, sinceTime, cluster, seen: run.seen, onLines: run.onLines, onStatus: run.onStatus });
      run.sockets.set(id, socket);
      run.timers.set(id, setTimeout(() => {
        run.timers.delete(id);
        socket.start();
      }, WS_CONNECT_DEBOUNCE_MS));
    }
    run.order = wanted.map((w) => w.id);
    socketsRef.current = [...run.sockets.values()];
    run.onStatus();
    // The run's key holds the rest of what the sockets read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, sourcesKey, demo]);

  const reconnect = useCallback(() => socketsRef.current.forEach((s) => s.reconnect()), []);

  // Streams that dropped while the connection was down wait out their
  // backoff (up to 30 s); when it comes back they connect at once.
  const backendHealthy = useAppStore((s) => s.backendHealthy);
  const wasHealthy = useRef(backendHealthy);
  useEffect(() => {
    if (backendHealthy && !wasHealthy.current) reconnect();
    wasHealthy.current = backendHealthy;
  }, [backendHealthy, reconnect]);

  // Demo mode has no server to stream from: every source reads its logs
  // over HTTP, where the demo answers with sample lines.
  const demoStatuses = useMemo(
    () => (demo ? (JSON.parse(sourcesKey) as LogSource[]).map((source): SourceStatus => ({ source, phase: "unavailable", lost: false, problems: [], answered: true })) : NO_STATUSES),
    [demo, sourcesKey],
  );
  if (demo) return { logs: NO_LINES, received: 0, statuses: enabled ? demoStatuses : NO_STATUSES, reconnect };

  const current = state.key === key && enabled ? state : undefined;
  return { logs: current?.logs ?? NO_LINES, received: current?.received ?? 0, statuses: current?.statuses ?? NO_STATUSES, reconnect };
}

// Accept HMR updates so edits to this file don't tear down active log streams.
if (import.meta.hot) {
  import.meta.hot.accept();
}
