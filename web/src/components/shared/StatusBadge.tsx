// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo } from "react";

import { stateText } from "@/kinds/status";
import { cn, parseResourceStatus } from "@/lib/utils";

type Tone = "ok" | "progress" | "warn" | "error" | "neutral";

function toneOf(color: string): Tone {
  if (color === "text-status-success") return "ok";
  if (color === "text-status-info") return "progress";
  if (color === "text-status-warning") return "warn";
  if (color === "text-status-error") return "error";
  return "neutral";
}

const TONE_CLASS: Record<Tone, string> = {
  // Healthy: a green dot and ordinary text, no chip.
  ok: "text-content-secondary",
  progress: "text-status-info",
  warn: "px-2 bg-status-warning-muted text-status-warning",
  error: "px-2 bg-status-error-muted text-status-error",
  neutral: "text-content-secondary",
};

const DOT_CLASS: Record<Tone, string> = {
  ok: "bg-status-success",
  progress: "bg-status-info",
  warn: "bg-status-warning",
  error: "bg-status-error",
  neutral: "bg-content-tertiary",
};

/**
 * A status word with a dot, in the words the lists use. Only problems get a
 * tinted chip; healthy and finished states (Running, Succeeded) read as plain
 * text.
 */
export const StatusBadge = memo(function StatusBadge({ status }: { status: string }) {
  const tone = toneOf(parseResourceStatus(status).color);

  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full py-0.5 kg-text-small font-medium", TONE_CLASS[tone])}>
      <span className={cn("w-1.5 h-1.5 shrink-0 rounded-full", DOT_CLASS[tone])} aria-hidden="true" />
      {stateText(status)}
    </span>
  );
});
