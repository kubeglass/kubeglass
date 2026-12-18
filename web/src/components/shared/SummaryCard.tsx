// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Filter, type LucideIcon } from "lucide-react";
import { Children, type ReactNode } from "react";

import { cn } from "@/lib/utils";

/** A count with its icon in the color of what it counts, and neutral when it is 0. */
export function SummaryCard({
  label,
  value,
  icon: Icon,
  color,
  bgColor,
  detail,
}: {
  label: string;
  value: number;
  icon: React.ElementType;
  color: string;
  bgColor: string;
  /** A line under the label, such as what the number is made of. */
  detail?: string;
}) {
  // Color says something needs a look; a count of none doesn't, so it is neutral.
  const none = value === 0;
  return (
    <div className="kg-card flex items-center gap-3">
      <div className={cn("w-8 h-8 shrink-0 rounded-md flex items-center justify-center", none ? "bg-surface-inset" : bgColor)}>
        <Icon className={cn("w-4 h-4", none ? "text-content-tertiary" : color)} aria-hidden="true" />
      </div>
      <div className="min-w-0">
        <p className="kg-page-title tabular-nums">{value}</p>
        <p className="kg-text-small text-content-secondary">{label}</p>
        {detail && <p className="kg-text-small text-content-tertiary">{detail}</p>}
      </div>
    </div>
  );
}

/**
 * The columns for so many cards, by the width they have: one row where
 * every card fits at 9rem, two even rows where they don't (4 + 3 rather
 * than 5 + 2), and two columns on a phone. The widths count the 1rem gaps.
 */
const CARD_COLUMNS: Record<number, string> = {
  4: "@min-[39rem]:grid-cols-4",
  5: "@min-[29rem]:grid-cols-3 @min-[49rem]:grid-cols-5",
  6: "@min-[29rem]:grid-cols-3 @min-[59rem]:grid-cols-6",
  7: "@min-[39rem]:grid-cols-4 @min-[69rem]:grid-cols-7",
  8: "@min-[39rem]:grid-cols-4 @min-[79rem]:grid-cols-8",
};

/** A page's SummaryCards, laid out in rows of even length (CARD_COLUMNS). */
export function SummaryCards({ children }: { children: ReactNode }) {
  const count = Children.toArray(children).length;
  return (
    <div className="@container">
      <div className={cn("grid grid-cols-2 gap-4", CARD_COLUMNS[count] ?? CARD_COLUMNS[4])}>{children}</div>
    </div>
  );
}

/**
 * Over a page's cards while its filters narrow them: the server counts what
 * it answers, so the cards count only what the filters pick, which this says.
 * With another icon it says what else they leave out, such as what KubeGlass
 * couldn't read.
 */
export function FilteredCounts({ children, icon: Icon = Filter }: { children: ReactNode; icon?: LucideIcon }) {
  return (
    <p className="flex items-center gap-1.5 kg-text-small text-content-tertiary">
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      {children}
    </p>
  );
}
