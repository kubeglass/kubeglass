// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * VirtualList - lightweight windowed list using @tanstack/react-virtual.
 *
 * Renders only visible items plus an overscan buffer. Ideal for long lists
 * of uniform or variable-height rows (timeline entries, audit events,
 * findings, etc.) that would otherwise mount thousands of DOM nodes.
 */

import { useVirtualizer } from "@tanstack/react-virtual";
import { memo, useRef } from "react";

import { cn } from "@/lib/utils";

interface VirtualListProps<T> {
  /** The full array of items to virtualize. */
  items: T[];
  /** Estimated height of each row in pixels. Actual height is auto-measured. */
  estimateSize: number;
  /** Render a single row. */
  renderItem: (item: T, index: number) => React.ReactNode;
  /** Stable key extractor. Falls back to index. */
  getKey?: (item: T, index: number) => string | number;
  /** Extra rows to render above/below the visible window. Default 5. */
  overscan?: number;
  /** className for the scroll container. Should include a fixed height. */
  className?: string;
  /** Pass-through ARIA label for the list container. */
  ariaLabel?: string;
}

function VirtualListInner<T>({
  items,
  estimateSize,
  renderItem,
  getKey,
  overscan = 5,
  className,
  ariaLabel,
}: VirtualListProps<T>) {
  const parentRef = useRef<HTMLDivElement>(null);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => estimateSize,
    overscan,
    getItemKey: getKey ? (index) => getKey(items[index]!, index) : undefined,
  });

  return (
    <div
      ref={parentRef}
      className={cn("overflow-auto focus-visible:outline-offset-[-2px]", className)}
      role="list"
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll area with no controls takes focus so the keyboard can scroll it (WCAG 2.1.1)
      tabIndex={0}
      aria-label={ariaLabel}
    >
      <div
        style={{ height: virtualizer.getTotalSize(), width: "100%", position: "relative" }}
      >
        {virtualizer.getVirtualItems().map((vRow) => (
          <div
            key={vRow.key}
            data-index={vRow.index}
            ref={virtualizer.measureElement}
            role="listitem"
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              transform: `translateY(${vRow.start}px)`,
            }}
          >
            {renderItem(items[vRow.index]!, vRow.index)}
          </div>
        ))}
      </div>
    </div>
  );
}

export const VirtualList = memo(VirtualListInner) as typeof VirtualListInner;
