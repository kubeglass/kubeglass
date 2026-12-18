// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** A log line's text as the viewer draws it: in its ANSI colors, with a filter's matches marked. */
import type { ReactNode } from "react";

import type { AnsiColor, AnsiSpan } from "@/lib/ansi";
import { cn } from "@/lib/utils";

import type { LogFilter } from "./log-model";

/** The text with the filter's matches marked. */
export function highlighted(text: string, filter: LogFilter | undefined): ReactNode {
  if (!filter) return text;
  const ranges = filter.ranges(text);
  if (ranges.length === 0) return text;
  const parts: ReactNode[] = [];
  let pos = 0;
  ranges.forEach(([start, end], i) => {
    if (start > pos) parts.push(text.slice(pos, start));
    parts.push(<mark key={i} className="rounded-sm bg-accent-muted text-accent">{text.slice(start, end)}</mark>);
    pos = end;
  });
  if (pos < text.length) parts.push(text.slice(pos));
  return parts;
}

/** The theme's colors for the ANSI colors a line has (tokens.css, 4.5:1 or more on either theme). */
const ANSI_TEXT: Record<AnsiColor, string> = {
  black: "text-ansi-black",
  red: "text-ansi-red",
  green: "text-ansi-green",
  yellow: "text-ansi-yellow",
  blue: "text-ansi-blue",
  magenta: "text-ansi-magenta",
  cyan: "text-ansi-cyan",
  white: "text-ansi-white",
};

/**
 * The text in the colors of its line's spans, which start offset
 * characters before it (the time and level it doesn't repeat), with the
 * filter's matches marked. A match is in the mark's color: an ANSI color
 * on the mark's tint over an error row's or the linked row's would be under
 * 4.5:1.
 */
export function styled(text: string, spans: readonly AnsiSpan[] | undefined, offset: number, filter: LogFilter | undefined): ReactNode {
  if (!spans) return highlighted(text, filter);
  const runs = spans
    .map((s) => ({ ...s, start: Math.max(0, s.start - offset), end: Math.min(text.length, s.end - offset) }))
    .filter((s) => s.end > s.start);
  const marks = filter ? filter.ranges(text) : [];
  const cuts = new Set([0, text.length]);
  for (const r of runs) cuts.add(r.start).add(r.end);
  for (const [a, b] of marks) cuts.add(a).add(b);
  const points = [...cuts].sort((a, b) => a - b);
  const parts: ReactNode[] = [];
  // The spans and the matches are in order and don't overlap, and every
  // edge of theirs is a cut: walk them along with the pieces, once.
  let ri = 0;
  let mi = 0;
  for (let k = 0; k + 1 < points.length; k++) {
    const a = points[k]!;
    const b = points[k + 1]!;
    while (ri < runs.length && runs[ri]!.end <= a) ri++;
    while (mi < marks.length && marks[mi]![1] <= a) mi++;
    const r = runs[ri];
    const run = r && r.start <= a && r.end >= b ? r : undefined;
    const m = marks[mi];
    const marked = !!m && m[0] <= a && m[1] >= b;
    let node: ReactNode = text.slice(a, b);
    if (run) {
      node = (
        <span key={k} className={cn(!marked && run.color && ANSI_TEXT[run.color], run.bold && "font-semibold", run.italic && "italic", run.underline && "underline")}>
          {node}
        </span>
      );
    }
    if (marked) node = <mark key={k} className="rounded-sm bg-accent-muted text-accent">{node}</mark>;
    parts.push(node);
  }
  return parts;
}
