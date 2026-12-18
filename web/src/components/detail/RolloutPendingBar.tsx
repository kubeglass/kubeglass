// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Loader2 } from "lucide-react";
import { memo } from "react";

import type { RolloutProgress } from "@/lib/pending-rollouts";

/** "Scaling to 5 · 3 of 5 ready" over a thin bar, while a scale or restart is under way. */
export const RolloutPendingBar = memo(function RolloutPendingBar({ progress }: { progress: RolloutProgress }) {
  const pct = progress.total ? Math.min(100, (progress.done / progress.total) * 100) : 0;
  return (
    <div className="space-y-1.5">
      <p className="flex items-center gap-1.5 text-xs font-medium text-status-info" role="status">
        <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
        {progress.text}
      </p>
      <div
        className="h-1 overflow-hidden rounded-full bg-surface-inset"
        role="progressbar"
        aria-label={progress.text}
        aria-valuemin={0}
        aria-valuemax={progress.total}
        aria-valuenow={progress.done}
      >
        <div className="h-full rounded-full bg-status-info transition-[width] duration-500 motion-reduce:transition-none" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
});
