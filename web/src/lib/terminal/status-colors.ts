// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Colors Kubernetes statuses in what commands print, as k9s does: Running in
 * green, Pending in yellow, CrashLoopBackOff in red, so a `kubectl get pods`
 * reads at a glance. It paints xterm.js decorations over the cells, so the
 * bytes a program wrote are untouched and a copy is plain text, and it leaves
 * programs that take over the screen (the alternate buffer: vim, top, k9s)
 * alone.
 */
import type { IDisposable, IMarker, ITheme, Terminal } from "@xterm/xterm";

export type StatusTone = "ok" | "progress" | "error";

const TONES: Record<string, StatusTone> = {
  Running: "ok", Completed: "ok", Succeeded: "ok", Ready: "ok", Bound: "ok", Available: "ok",
  Active: "ok", Healthy: "ok", Synced: "ok", Deployed: "ok",
  Pending: "progress", ContainerCreating: "progress", PodInitializing: "progress", Terminating: "progress",
  Progressing: "progress", OutOfSync: "progress", Unknown: "progress", SchedulingDisabled: "progress",
  Released: "progress", Suspended: "progress",
  CrashLoopBackOff: "error", Error: "error", Failed: "error", ImagePullBackOff: "error", ErrImagePull: "error",
  OOMKilled: "error", Evicted: "error", NotReady: "error", CreateContainerConfigError: "error",
  CreateContainerError: "error", RunContainerError: "error", InvalidImageName: "error", Degraded: "error", BackOff: "error", Lost: "error",
};

// Whole words only: not "Running" in "RunningJobs", and the words keep their case,
// so the READY and STATUS column headers stay as they are.
const WORD = new RegExp(`(?<![\\w-])(${Object.keys(TONES).sort((a, b) => b.length - a.length).join("|")})(?![\\w-])`, "g");

/** The statuses in one line of output: where each starts, how long it is and its tone. */
export function statusSpans(text: string): { x: number; width: number; tone: StatusTone }[] {
  const out: { x: number; width: number; tone: StatusTone }[] = [];
  for (const m of text.matchAll(WORD)) out.push({ x: m.index, width: m[0].length, tone: TONES[m[0]]! });
  return out;
}

/** The terminal theme's colors for each tone. */
export function toneColors(theme: ITheme | undefined): Record<StatusTone, string> {
  return {
    ok: theme?.green ?? "#22c55e",
    progress: theme?.yellow ?? "#eab308",
    error: theme?.red ?? "#ef4444",
  };
}

/** Lines scanned at most per write, so a burst of output can't stall the terminal. */
const MAX_LINES = 500;

/**
 * Colors statuses as lines are finished. `enabled` is read on every write,
 * so turning the setting off stops it at once; lines already colored stay.
 */
export function attachStatusColors(term: Terminal, enabled: () => boolean): IDisposable {
  // The first line not scanned yet. A marker, so it follows the line when
  // the scrollback drops lines from the top.
  let next: IMarker | undefined;
  const sub = term.onWriteParsed(() => {
    const buf = term.buffer.active;
    if (!enabled() || buf.type !== "normal") return;
    const cursor = buf.baseY + buf.cursorY;
    const from = Math.max(next && !next.isDisposed ? next.line : 0, cursor - MAX_LINES);
    const colors = toneColors(term.options.theme);
    // Only finished lines: the cursor's may still grow.
    for (let y = from; y < cursor; y++) {
      const text = buf.getLine(y)?.translateToString(true);
      if (!text) continue;
      for (const s of statusSpans(text)) {
        const marker = term.registerMarker(y - cursor);
        if (marker) term.registerDecoration({ marker, x: s.x, width: s.width, foregroundColor: colors[s.tone] });
      }
    }
    next?.dispose();
    next = term.registerMarker(0);
  });
  return { dispose: () => { sub.dispose(); next?.dispose(); } };
}
