// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Dates and times as the app shows them, on a page or in a tooltip: in the
 * app's language (Settings › Language, not the browser's) and on the
 * user's clock (Settings › Time format, 12 or 24 hours). Every date goes
 * through these, so a pod's Created reads "Oct 11, 2026, 13:21" on a 24-hour
 * clock wherever it is shown.
 */
import { currentLocale } from "@/i18n";
import { useAppStore } from "@/stores/appStore";

type When = Date | number | string;

/** The user's clock: true for 12 hours (AM/PM). */
const userHour12 = () => useAppStore.getState().timeFormat === "12h";

function toDate(at: When): Date | undefined {
  const d = at instanceof Date ? at : new Date(at);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** The hour options for the user's clock; hourCycle h23 so midnight is 00, not 24. */
function clock(hour12: boolean, seconds: boolean): Intl.DateTimeFormatOptions {
  return {
    ...(hour12 ? { hour: "numeric", hour12: true } : { hour: "2-digit", hourCycle: "h23" }),
    minute: "2-digit",
    ...(seconds && { second: "2-digit" }),
  };
}

export interface DateTimeOptions {
  /** With seconds, as in an exact time of an event. */
  seconds?: boolean;
  /** The clock; the user's setting when not given. */
  hour12?: boolean;
}

/** "Oct 11, 2026, 13:21" (or "Oct 11, 2026, 1:21 PM"); empty for no date. */
export function formatDateTime(at: When, opts: DateTimeOptions = {}): string {
  const d = toDate(at);
  if (!d) return "";
  return d.toLocaleString(currentLocale(), { year: "numeric", month: "short", day: "numeric", ...clock(opts.hour12 ?? userHour12(), !!opts.seconds) });
}

/** "Oct 11, 2026", or "Oct 11" for a date in this year when short; empty for no date. */
export function formatDate(at: When, opts: { short?: boolean; now?: number } = {}): string {
  const d = toDate(at);
  if (!d) return "";
  const thisYear = d.getFullYear() === new Date(opts.now ?? Date.now()).getFullYear();
  return d.toLocaleDateString(currentLocale(), { month: "short", day: "numeric", ...(opts.short && thisYear ? {} : { year: "numeric" }) });
}

/** "13:21" or "13:21:05" (or "1:21 PM"); empty for no date. */
export function formatTime(at: When, opts: DateTimeOptions = {}): string {
  const d = toDate(at);
  if (!d) return "";
  return d.toLocaleTimeString(currentLocale(), clock(opts.hour12 ?? userHour12(), !!opts.seconds));
}
