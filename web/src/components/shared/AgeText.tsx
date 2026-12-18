// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo, type ReactNode } from "react";

import { useSharedNow } from "@/hooks/useNow";
import { cn, formatAge } from "@/lib/utils";

/**
 * Return a Tailwind text-color class based on how recently a resource was created.
 * Uses k9s-style visual freshness: newer resources stand out, older ones fade.
 */
export function getAgeColorClass(dateStr: string | Date): string {
  try {
    const date = typeof dateStr === "string" ? new Date(dateStr) : dateStr;
    if (isNaN(date.getTime())) return "text-content-tertiary";
    const seconds = Math.max(0, (Date.now() - date.getTime()) / 1000);
    if (seconds < 300) return "text-accent";           // < 5 min  - brand accent
    if (seconds < 3600) return "text-content";          // < 1 hour - primary text
    if (seconds < 86400) return "text-content-secondary"; // < 1 day  - secondary
    return "text-content-tertiary";                       // ≥ 1 day  - faded
  } catch {
    return "text-content-tertiary";
  }
}

interface AgeTextProps {
  /** ISO timestamp string or Date of the resource's creation. */
  date: string | Date;
  className?: string;
}

/** Ages up to this show seconds ("9m59s", see formatAge), so they tick every second. */
const SECONDS_SHOWN_MS = 10 * 60_000;

/**
 * How often an age changes as shown: every second while it shows seconds,
 * else every 15 s. now may be up to a tick old, so a date after it is young.
 */
export function ageTick(date: string | Date, now: number): number {
  return now - new Date(date).getTime() < SECONDS_SHOWN_MS ? 1000 : 15_000;
}

/**
 * Re-renders as the age of date changes as shown (ageTick), on the shared
 * clocks: each second while it shows seconds, else each 15 s.
 */
export function useAgeTick(date: string | Date): void {
  const now = useSharedNow();
  useSharedNow(ageTick(date, now));
}

/**
 * Text with an age in it that stays current, as AgeText's does: an age in a
 * sentence of a row that re-renders only when its object changes ("for 5m",
 * "by kubectl, 2m ago"). children renders the text.
 */
export function LiveAge({ date, children }: { date: string | Date; children: () => ReactNode }) {
  useAgeTick(date);
  return <>{children()}</>;
}

/**
 * Render a resource age with color-coded freshness.
 * Drop-in replacement for `<span className="text-content-tertiary text-xs">{formatAge(date)}</span>`.
 */
export const AgeText = memo(function AgeText({ date, className }: AgeTextProps) {
  // Ticks on its own: a list row only re-renders when its object changes.
  // Every age follows the shared 15-second clock; one young enough to show
  // seconds follows the shared one-second clock too, until it isn't.
  useAgeTick(date);
  const age = formatAge(date);
  const color = getAgeColorClass(date);
  return (
    <span className={cn("text-xs whitespace-nowrap", color, className)} title={typeof date === "string" ? date : date.toISOString()}>
      {age}
    </span>
  );
});
