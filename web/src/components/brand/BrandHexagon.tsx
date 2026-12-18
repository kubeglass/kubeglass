// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo } from "react";

import { cn } from "@/lib/utils";

/**
 * KubeGlass brand hexagon mark.
 *
 * Renders the logo hexagon with the official cyan -> purple gradient
 * (#06b6d4 -> #a855f7) matching the favicon. Optionally shows a pulsing
 * gradient-filled center dot to convey "live system" status.
 *
 * Uses inline SVG so the gradient renders correctly everywhere (Lucide
 * icons only support flat `currentColor` strokes).
 */

interface BrandHexagonProps {
  /** Overall size in Tailwind w/h units, e.g. "w-7 h-7" */
  className?: string;
  /** Show the animated pulsing center dot (default: true) */
  pulse?: boolean;
  /** SVG stroke-width for the hexagon outline */
  strokeWidth?: number;
  /** Extra wrapper props */
  "aria-hidden"?: boolean;
}

// Unique gradient ID prefix to avoid collisions when multiple instances render
let _idCounter = 0;

export const BrandHexagon = memo(function BrandHexagon({
  className,
  pulse = true,
  strokeWidth = 1.5,
  "aria-hidden": ariaHidden = true,
}: BrandHexagonProps) {
  // Stable per-mount ID so multiple hexagons on the same page each get
  // their own gradient definition (SVG `id` must be unique in the DOM).
  const id = `kg-brand-${++_idCounter}`;

  return (
    <div className={cn("relative inline-flex items-center justify-center shrink-0", className)}>
      <svg
        viewBox="0 0 64 64"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="w-full h-full"
        aria-hidden={ariaHidden}
      >
        <defs>
          <linearGradient id={`${id}-g`} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#06b6d4" />
            <stop offset="100%" stopColor="#a855f7" />
          </linearGradient>
        </defs>
        <polygon
          points="32,4 58,18 58,46 32,60 6,46 6,18"
          stroke={`url(#${id}-g)`}
          strokeWidth={strokeWidth * (64 / 28)} // scale relative to typical 28px render size
          fill="none"
        />
      </svg>
      {pulse && (
        <div className="absolute inset-0 flex items-center justify-center">
          <div
            className="w-[22%] h-[22%] rounded-full animate-pulse-slow"
            style={{
              background: "linear-gradient(135deg, #06b6d4, #a855f7)",
            }}
          />
        </div>
      )}
    </div>
  );
});
