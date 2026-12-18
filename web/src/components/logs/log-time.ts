// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * How every log view shows a line's time, so the Logs tab, a problem's
 * last-run excerpt and copied lines agree: the time of day on the user's
 * clock (Settings, 12 or 24 hours) with milliseconds, and the date in front
 * when the line is from another day.
 */
import { formatDate } from "@/lib/date-format";
import { leadingTime, withoutLeadingTime } from "@/lib/log-utils";
import { useAppStore } from "@/stores/appStore";

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * "22:11:50.214" (or "10:11:50.214 PM"), with "Oct 4 " in front for a line
 * from another day and the year for another year. Empty for no time.
 */
export function formatLogTime(at: Date | number | string, opts: { hour12?: boolean; now?: number } = {}): string {
  const d = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const hour12 = opts.hour12 ?? useAppStore.getState().timeFormat === "12h";
  const h = d.getHours();
  const rest = `${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  // i18n-ignore
  const time = hour12 ? `${h % 12 || 12}:${rest} ${h < 12 ? "AM" : "PM"}` : `${pad(h)}:${rest}`;
  const now = new Date(opts.now ?? Date.now());
  if (sameDay(d, now)) return time;
  const date = formatDate(d, { short: true, now: now.getTime() });
  return `${date} ${time}`;
}

/** The exact time for a tooltip or a copied line: RFC 3339 in UTC, as kubectl logs --timestamps prints it. */
export function exactLogTime(at: Date | number | string): string {
  const d = at instanceof Date ? at : new Date(at);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

/**
 * A raw log line split into the time the program wrote at its start and the
 * rest, for views that show lines as text (the problem banner's excerpt):
 * show `formatLogTime(at)` and `text`.
 */
export function splitLogTime(line: string): { at?: Date; text: string } {
  const at = leadingTime(line);
  return at ? { at, text: withoutLeadingTime(line) } : { text: line };
}
