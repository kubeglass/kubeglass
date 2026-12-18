// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The strip beside the terminal with a marker for each command block: green
 * when it succeeded, red when it failed, gray while it runs.
 */
import {
  CheckCircle2,
  Clock,
  Download,
  XCircle,
} from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { useTerminalStore } from "@/stores/terminalStore";
import type { CommandBlock } from "@/types/terminal";
/** Stable empty array to avoid creating a new `[]` on every selector call.
 *  Without this, `s.commandBlocks[id] ?? []` returns a fresh array each
 *  time the selector runs, which Zustand v5 + React 18's
 *  useSyncExternalStore interprets as tearing -> infinite retry loop. */
const EMPTY_BLOCKS: CommandBlock[] = [];

interface CommandBlockGutterProps {
  /** Terminal session id to pull command blocks for. */
  sessionId: string;
  /** Pixel height of the terminal viewport. */
  terminalHeight: number;
  /** Total buffer lines (scrollback + viewport). */
  totalLines: number;
  /** Number of visible rows in the viewport. */
  viewportRows: number;
  /** Current scroll offset in lines from top of buffer. */
  scrollOffset: number;
  /** Callback to scroll the terminal to a specific buffer line. */
  onScrollToLine: (line: number) => void;
  /** Callback to export a completed command block's output. */
  onExportBlock: (block: CommandBlock) => void;
}

/** Width of the gutter strip in pixels: the terminal's left padding, so the markers sit beside the text. */
export const GUTTER_WIDTH = 12;
/** Diameter of each block marker dot in pixels. */
const MARKER_SIZE = 6;
/** Maximum characters to show in the tooltip command preview. */
const MAX_COMMAND_PREVIEW = 40;

/** Truncate a string to `max` characters, appending "…" if trimmed. */
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Return a status descriptor for a command block. */
function blockStatus(block: CommandBlock): {
  color: string;
  label: string;
  icon: typeof CheckCircle2;
} {
  if (block.exitCode === undefined) {
    return {
      color: "bg-content-tertiary",
      label: t("commandGutter.running"),
      icon: Clock,
    };
  }
  if (block.exitCode === 0) {
    return {
      color: "bg-status-success",
      label: t("commandGutter.success0"),
      icon: CheckCircle2,
    };
  }
  return {
    color: "bg-status-error",
    label: t("commandGutter.failed", { exitCode: block.exitCode }),
    icon: XCircle,
  };
}

/**
 * Renders a thin vertical gutter on the left side of the terminal with
 * colored dot markers for each command block.  Hovering a marker shows a
 * tooltip with the command preview and exit status; clicking scrolls the
 * terminal to that block.  A small "Export" button appears on hover for
 * completed blocks.
 */
export function CommandBlockGutter({
  sessionId,
  terminalHeight,
  totalLines,
  viewportRows,
  scrollOffset,
  onScrollToLine,
  onExportBlock,
}: CommandBlockGutterProps) {
  const blocks = useTerminalStore(
    (s) => s.commandBlocks[sessionId] ?? EMPTY_BLOCKS,
  );

  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  /** Map each block to a vertical pixel offset within the gutter. */
  const markers = useMemo(() => {
    if (totalLines <= 0) return [];
    return blocks.map((block) => {
      const ratio = block.promptStart / totalLines;
      const top = Math.round(ratio * terminalHeight);
      return { block, top };
    });
  }, [blocks, totalLines, terminalHeight]);

  const handleMarkerClick = useCallback(
    (block: CommandBlock) => {
      onScrollToLine(block.promptStart);
    },
    [onScrollToLine],
  );

  if (blocks.length === 0) return null;

  return (
    <div
      ref={gutterRef}
      className="absolute left-0 top-0 z-10 select-none"
      style={{ width: GUTTER_WIDTH, height: terminalHeight }}
    >
      {/* Vertical rail */}
      <div
        className="absolute left-1/2 top-0 -translate-x-1/2 w-px h-full bg-border/40"
        aria-hidden
      />

      {markers.map(({ block, top }) => {
        const status = blockStatus(block);
        const isHovered = hoveredId === block.id;
        const isCompleted = block.exitCode !== undefined;

        return (
          <div
            key={block.id}
            className="absolute left-0 flex items-center"
            style={{ top, width: GUTTER_WIDTH, height: MARKER_SIZE }}
            onMouseEnter={() => setHoveredId(block.id)}
            onMouseLeave={() => setHoveredId(null)}
          >
            {/* Marker dot */}
            <button
              type="button"
              className={cn(
                "mx-auto rounded-full transition-transform",
                status.color,
                isHovered && "scale-150",
              )}
              style={{ width: MARKER_SIZE, height: MARKER_SIZE }}
              onClick={() => handleMarkerClick(block)}
              aria-label={t("commandGutter.scrollTo", { command: block.command ?? t("common.unknown") })}
            />

            {/* Tooltip + export button (shown on hover) */}
            {isHovered && (
              <div
                className={cn(
                  "absolute left-full ml-1 flex items-center gap-1.5",
                  "rounded-md border border-border bg-surface px-2 py-1",
                  "shadow-lg whitespace-nowrap text-xs leading-tight",
                  "pointer-events-auto z-20",
                )}
              >
                <status.icon className="h-3 w-3 shrink-0 text-content-tertiary" />

                <span className="text-content-secondary max-w-[200px] truncate">
                  {block.command
                    ? truncate(block.command, MAX_COMMAND_PREVIEW)
                    : "…"}
                </span>

                <span className="text-content-tertiary">
                  - {status.label}
                </span>

                {isCompleted && (
                  <button
                    type="button"
                    className={cn(
                      "ml-1 rounded p-0.5 text-content-tertiary",
                      "hover:text-content hover:bg-surface-inset transition-colors",
                    )}
                    onClick={(e) => {
                      e.stopPropagation();
                      onExportBlock(block);
                    }}
                    aria-label={t("commandGutter.exportOutput")}
                    title={t("commandGutter.exportOutput")}
                  >
                    <Download className="h-3 w-3" />
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}

      {/* Viewport indicator */}
      {totalLines > viewportRows && (
        <div
          className="absolute left-0 w-full rounded-sm bg-accent/20 pointer-events-none"
          style={{
            top: Math.round((scrollOffset / totalLines) * terminalHeight),
            height: Math.max(
              4,
              Math.round((viewportRows / totalLines) * terminalHeight),
            ),
          }}
          aria-hidden
        />
      )}
    </div>
  );
}

