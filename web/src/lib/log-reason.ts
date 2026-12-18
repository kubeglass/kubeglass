// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Which line of a container's last lines says why it stopped. Lines are
 * ranked by how bad they say things are: a FATAL, a Go panic or fatal
 * error first, then an ERROR or an exception, then a line with no level
 * whose words say something failed (refused, no such host, exit code 1).
 * Of the worst kind, the first one is the reason: what follows it is
 * mostly what the program did on its way out (closing pools, flushing,
 * npm's ERR! trailer).
 *
 * Levels are read as programs write them ([ERROR], ERROR:, level=error,
 * "level":"error", klog's E1011), never from a path or a file's name in
 * a stack frame (/internal/error/, err.go).
 */

/** 3: fatal; 2: an error; 1: words that say something failed, on a line with no level; 0: none of these. */
export type Severity = 0 | 1 | 2 | 3;

const FATAL_LEVELS = new Set(["FATAL", "PANIC", "DPANIC", "CRITICAL", "CRIT", "EMERG", "EMERGENCY", "ALERT"]);
const ERROR_LEVELS = new Set(["ERROR", "ERR"]);

// A word of its own: not part of a longer word, a path (/error/), a file's name (err.go) or a name-with-dashes.
const ALONE_BEFORE = String.raw`(?<![\w/.\-])`;
const ALONE_AFTER = String.raw`(?![\w]|[/.\-]\w)`;

/** A level in capitals: [ERROR], ERROR:, ERR!, | WARN |. */
const BARE_LEVEL = new RegExp(`${ALONE_BEFORE}(FATAL|PANIC|DPANIC|CRITICAL|CRIT|EMERG(?:ENCY)?|ERROR|ERR|WARN(?:ING)?|NOTICE|INFO|DEBUG|TRACE)${ALONE_AFTER}`);
/** level=error, lvl=WARN, severity: "error", "level":"fatal". */
const KEYED_LEVEL = /\b(?:level|lvl|severity|loglevel)["']?\s*[=:]\s*["']?(fatal|panic|dpanic|critical|crit|emerg(?:ency)?|alert|error|err|warn(?:ing)?|notice|info|debug|trace)\b/i;
/** klog and glog: E1011 10:00:00.000000 */
const KLOG_LEVEL = /(?:^|\s)([IWEF])\d{4} \d{2}:\d{2}:\d{2}/;

/** Lines with no level that still say the program stopped: Go's panic: and fatal error:, PHP's Fatal error:. */
const FATAL_LINE = new RegExp(`${ALONE_BEFORE}(?:panic|fatal(?: error)?):`, "i");
/** Error: and TypeError: (JavaScript, Python), java.lang.IllegalStateException:, Exception in thread, a traceback. */
const ERROR_LINE = new RegExp(`${ALONE_BEFORE}(?:[\\w$]+\\.)*(?:\\w*Error|\\w*Exception)(?::|\\s+in thread)|Traceback \\(most recent call last\\)|${ALONE_BEFORE}error:`, "i");
/** Words that say something failed, on a line that names no level. */
const FAILURE_WORDS = new RegExp(`${ALONE_BEFORE}(?:error|failed|failure|refused|denied|not found|no such|cannot|can't|unable|timed? ?out|killed|oom(?:killed)?|exit(?:ed)? (?:code|status))${ALONE_AFTER}`, "i");

/** The level a line names, in capitals, or undefined when it names none. */
function levelOf(line: string): string | undefined {
  const keyed = KEYED_LEVEL.exec(line)?.[1];
  if (keyed) return keyed.toUpperCase();
  const klog = KLOG_LEVEL.exec(line)?.[1];
  if (klog) return { I: "INFO", W: "WARN", E: "ERROR", F: "FATAL" }[klog];
  return BARE_LEVEL.exec(line)?.[1];
}

export function lineSeverity(line: string): Severity {
  const level = levelOf(line);
  if (level) {
    if (FATAL_LEVELS.has(level)) return 3;
    if (ERROR_LEVELS.has(level)) return 2;
    // INFO, WARN and the rest: whatever the words say, the program didn't stop there.
    return FATAL_LINE.test(line) ? 3 : 0;
  }
  if (FATAL_LINE.test(line)) return 3;
  if (ERROR_LINE.test(line)) return 2;
  return FAILURE_WORDS.test(line) ? 1 : 0;
}

/** The index of the line most likely to say why: the first of the worst kind, else the last line. */
export function reasonLine(lines: readonly string[]): number {
  let at = lines.length - 1;
  let worst = 0;
  lines.forEach((line, i) => {
    const s = lineSeverity(line);
    if (s > worst) {
      worst = s;
      at = i;
    }
  });
  return at;
}
