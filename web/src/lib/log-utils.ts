// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Log parsing: severity detection, timestamp extraction. */

/** Supported severity levels for log entries. */
type LogLevel = "ERROR" | "WARN" | "INFO" | "DEBUG";

/** The level words a line starts with: "WARN …", "[error] …". */
const FIRST_WORDS = new Map<string, LogLevel>([
  ["error", "ERROR"], ["err", "ERROR"], ["fatal", "ERROR"], ["panic", "ERROR"], ["crit", "ERROR"],
  ["warn", "WARN"], ["warning", "WARN"],
  ["info", "INFO"],
  ["debug", "DEBUG"], ["trace", "DEBUG"],
]);
/** Level words that read the same as the level's name. */
const SAME_AS_LABEL = new Set(["error", "warn", "warning", "info", "debug"]);
/** The values of a level field (level=…, "severity": …), which say more words. */
const LEVEL_WORDS = new Map<string, LogLevel>([
  ...FIRST_WORDS, ["critical", "ERROR"], ["emerg", "ERROR"], ["emergency", "ERROR"], ["alert", "ERROR"],
  ["information", "INFO"], ["notice", "INFO"], ["verbose", "DEBUG"],
]);

/** A level the line declares: level=warn (logfmt), or a level word first, like "WARN …" or "[error] …". */
const DECLARED_FIELD = /\b(?:level|lvl|severity)=["']?([a-z]+)/i;
const DECLARED_FIRST = /^[[(<]?([a-z]+)[\])>]?(?::|\s|$)/i;
/** klog's "E1005 22:11:50.123456 …": a severity letter and the date. */
const KLOG = /^([EWIF])\d{4} \d{2}:\d{2}:\d{2}/;
const KLOG_LEVELS: Record<string, LogLevel> = { E: "ERROR", F: "ERROR", W: "WARN", I: "INFO" };

/**
 * A line's severity, and whether the line said it: a level it declares
 * comes first (klog's letter, level=…, a level word at the start), then
 * words in the message, with errors before warnings before debug. Lines
 * that say nothing are INFO, not known.
 */
export function lineLevel(msg: string): { level: LogLevel; known: boolean } {
  const line = withoutLeadingTime(msg ?? "");
  const klog = KLOG.exec(line);
  if (klog) return { level: KLOG_LEVELS[klog[1]!]!, known: true };
  const declared = LEVEL_WORDS.get(DECLARED_FIELD.exec(line)?.[1]?.toLowerCase() ?? "") ?? FIRST_WORDS.get(DECLARED_FIRST.exec(line)?.[1]?.toLowerCase() ?? "");
  if (declared) return { level: declared, known: true };
  if (/\b(ERROR|ERR|FATAL|PANIC)\b/i.test(line)) return { level: "ERROR", known: true };
  if (/\bWARN(ING)?\b/i.test(line)) return { level: "WARN", known: true };
  if (/\b(DEBUG|TRACE)\b/i.test(line)) return { level: "DEBUG", known: true };
  if (/\bINFO\b/i.test(line)) return { level: "INFO", known: true };
  return { level: "INFO", known: false };
}

/**
 * A line without the level word it starts with ("INFO  started" is
 * "started"), for a view that shows the level in its own column. Other
 * lines, and those that start with FATAL, TRACE and the like, stay as they are.
 */
export function withoutLeadingLevel(line: string): string {
  const m = DECLARED_FIRST.exec(line);
  // Only the words the column shows: FATAL or TRACE say more than ERROR or DEBUG.
  if (!m || !SAME_AS_LABEL.has(m[1]!.toLowerCase())) return line;
  const rest = line.slice(m[0].length).replace(/^\s+/, "");
  return rest || line;
}

/** The level a structured (JSON) line gives in its level, severity or lvl field. */
export function jsonLevel(parsed: unknown): LogLevel | undefined {
  if (!parsed || typeof parsed !== "object") return undefined;
  const fields = parsed as Record<string, unknown>;
  for (const key of ["level", "severity", "lvl", "loglevel", "log.level"]) {
    const v = fields[key];
    if (typeof v === "string" && LEVEL_WORDS.has(v.toLowerCase())) return LEVEL_WORDS.get(v.toLowerCase());
    // Bunyan and pino: 10 trace … 60 fatal.
    if (typeof v === "number") return v >= 50 ? "ERROR" : v >= 40 ? "WARN" : v >= 30 ? "INFO" : "DEBUG";
  }
  return undefined;
}

/**
 * Return `true` when the given error originated from an aborted `fetch` or
 * a closed `ReadableStream` - i.e. the user navigated away or the component
 * unmounted while data was still in-flight.
 *
 * Callers should use this to suppress confusing "JSON parse error" toasts
 * that would otherwise appear when the response body is truncated mid-stream.
 */
export function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return false;
}

/**
 * Attempt to parse a log line as JSON.
 *
 * Returns `{ isJson: true, parsed }` when the line is a valid JSON object,
 * or `{ isJson: false }` otherwise.  Non-{@link SyntaxError} exceptions
 * (e.g. from a reviver) are re-thrown rather than silently swallowed.
 *
 * Empty / blank strings are short-circuited to avoid the overhead of
 * `JSON.parse` - this is common when an aborted fetch yields an empty
 * chunk or the stream closes between newlines.
 *
 * @param line - A single raw log line.
 */
export function tryParseJson(line: string): { readonly isJson: boolean; readonly parsed?: unknown } {
  if (!line || !line.trim()) return { isJson: false };

  try {
    const p = JSON.parse(line) as unknown;
    if (typeof p === "object" && p !== null) return { isJson: true, parsed: p };
    return { isJson: false };
  } catch (e) {
    // Abort-related errors should never propagate - they're expected when
    // a fetch is canceled while the response body is being consumed.
    if (isAbortError(e)) return { isJson: false };
    if (!(e instanceof SyntaxError)) throw e;
    return { isJson: false };
  }
}

/** A timestamp a program wrote at the start of its log line: RFC 3339, or the same with a space and a comma. */
const LEADING_TIME = /^\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?\s+/;

/** The time at the start of a log line, if it has one. */
export function leadingTime(line: string): Date | undefined {
  const m = LEADING_TIME.exec(line);
  if (!m) return undefined;
  const d = new Date(m[0].trim().replace(/^\[|\]$/g, "").replace(",", ".").replace(" ", "T"));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** A log line without the time at its start, for a view that shows the time in its own column. */
export function withoutLeadingTime(line: string): string {
  return line.replace(LEADING_TIME, "");
}
