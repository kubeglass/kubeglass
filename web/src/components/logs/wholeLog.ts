// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The whole log of the containers a viewer shows, or every line of the
 * time range it shows, for a download when the viewer no longer holds
 * every line: each container's log as the API server has it (GET
 * …/pods/{pod}/log), with its times as `kubectl logs --timestamps` prints
 * them, in time order and tagged with its pod and container when there
 * are several.
 */
import { MAX_LOG_TEXT } from "@/hooks/observability/useLogStream";
import { apiClient, P } from "@/lib/api";

/** The most of one container's log GET …/pods/{pod}/log sends: its first 10 MiB (internal/api handleGetPodLogs). */
export const SERVER_LOG_BYTES = 10 * 1024 * 1024;

/** How long one container's log may take to come. */
const WHOLE_LOG_TIMEOUT_MS = 120_000;

/** The share of the server's 10 MiB a log's newest lines are asked for in, so that they all come. */
const NEWEST_SHARE = 0.9;

/** Color codes, which the viewer draws and a file would show as text. */
// eslint-disable-next-line no-control-regex -- the escape character is what the codes start with
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export interface WholeLogTarget {
  pod: string;
  container: string;
}

export interface WholeLog {
  text: string;
  /** The containers whose log is longer than the server sends: the text has its newest lines, about 10 MiB of them. */
  capped: WholeLogTarget[];
  /** How many containers were left out, so the text stays within maxText. */
  left: number;
}

/** How many lines text holds. */
function lineCount(text: string): number {
  let n = 0;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) n++;
  return n;
}

/** How many times a log's newest lines are asked for again while they are still more than the server sends. */
const NEWEST_TRIES = 4;
/** How many of the last lines of a cut read tell how long the lines after them are. */
const RECENT_LINES = 100;

/**
 * How many of the newest of tail lines fit in NEWEST_SHARE of the
 * server's 10 MiB, from text, the read of them the server cut there: its
 * lines are the oldest of them. The ones it cut off are taken to be as
 * long as its last few, which are the newest it has.
 */
function newestThatFit(text: string, tail: number): number {
  const lines = text.split("\n");
  // The last is cut short, or empty after the last newline.
  lines.pop();
  const sizes = lines.map((l) => l.length + 1);
  const recent = sizes.slice(-RECENT_LINES);
  const perLine = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : 1;
  const budget = SERVER_LOG_BYTES * NEWEST_SHARE;
  const unseen = Math.max(0, tail - lines.length);
  const unseenBytes = unseen * perLine;
  if (unseenBytes >= budget) return Math.max(1, Math.floor(budget / perLine));
  let left = budget - unseenBytes;
  let fit = 0;
  for (let i = sizes.length - 1; i >= 0 && sizes[i]! <= left; i--) {
    left -= sizes[i]!;
    fit++;
  }
  return Math.max(1, Math.min(tail - 1, unseen + fit));
}

/**
 * Reads each target's log, one at a time: the whole log, or with
 * sinceSeconds that many seconds of it, from the run before the last
 * restart when previous is set. A log longer than the server sends is read
 * again for as many of its newest lines as fit, where the server would
 * have sent its oldest, and again for fewer while they still don't. tag names a line's pod and container when there
 * are several. Past maxText characters, the targets after go unread.
 */
export async function fetchWholeLog({ namespace, targets, previous, cluster, tag, sinceSeconds, maxText = MAX_LOG_TEXT, signal }: {
  namespace: string;
  targets: readonly WholeLogTarget[];
  previous: boolean;
  cluster?: string;
  tag?: (pod: string, container: string) => string | undefined;
  sinceSeconds?: number;
  maxText?: number;
  signal?: AbortSignal;
}): Promise<WholeLog> {
  const capped: WholeLogTarget[] = [];
  const texts: { target: WholeLogTarget; text: string }[] = [];
  let size = 0;
  for (const target of targets) {
    if (size > maxText) break;
    const read = (tailLines: number) => {
      const params = new URLSearchParams({ container: target.container, timestamps: "true", tailLines: String(tailLines) });
      if (sinceSeconds) params.set("sinceSeconds", String(sinceSeconds));
      if (previous) params.set("previous", "true");
      return apiClient.getText(`/api/v1/namespaces/${P(namespace)}/pods/${P(target.pod)}/log?${params}`, { cluster, signal, timeoutMs: WHOLE_LOG_TIMEOUT_MS });
    };
    let text = await read(0);
    if (new Blob([text]).size >= SERVER_LOG_BYTES) {
      capped.push(target);
      let tail = Math.max(1, Math.floor(lineCount(text) * NEWEST_SHARE));
      text = await read(tail);
      // The newest lines can be longer than the oldest (JSON or stack
      // traces after short startup lines): the server cut them too, and
      // sent their oldest. Fewer again, at their own length.
      for (let tries = 1; tries < NEWEST_TRIES && tail > 1 && new Blob([text]).size >= SERVER_LOG_BYTES; tries++) {
        tail = newestThatFit(text, tail);
        text = await read(tail);
      }
    }
    size += text.length;
    texts.push({ target, text: text.replace(ANSI, "") });
  }
  return { text: inTimeOrder(texts, tag), capped, left: targets.length - texts.length };
}

/**
 * The lines of each log, which start with the API server's time, in time
 * order; a line keeps its time as written, and tag's word for its pod and
 * container goes after it. Only the times are read: a log can be 10 MiB.
 */
function inTimeOrder(texts: readonly { target: WholeLogTarget; text: string }[], tag?: (pod: string, container: string) => string | undefined): string {
  const lines: { at: number; n: number; line: string }[] = [];
  let n = 0;
  for (const { target, text } of texts) {
    const word = tag?.(target.pod, target.container);
    let at = 0;
    for (const line of text.split("\n")) {
      if (!line) continue;
      const space = line.indexOf(" ");
      const time = space > 0 ? Date.parse(line.slice(0, space)) : NaN;
      // A line without a time (a log the kubelet couldn't stamp) goes after the one before it.
      if (!Number.isNaN(time)) at = time;
      lines.push({ at, n: n++, line: word && space > 0 ? `${line.slice(0, space)} [${word}]${line.slice(space)}` : line });
    }
  }
  if (texts.length > 1) lines.sort((a, b) => a.at - b.at || a.n - b.n);
  return lines.map((l) => l.line).join("\n");
}
