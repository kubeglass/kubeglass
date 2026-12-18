// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useEffect, useRef, useState } from "react";

import { debugContainerFor, debugFailure } from "@/lib/terminal/debug-container";

import { warnDebuggerCantRead } from "./debugNotice";

/**
 * Starts a debug container for a container of the pod (or finds its running
 * one), for a shell panel's buttons: busy says which button started it,
 * problem why it couldn't. start's then gets the debug container's name and
 * whether it reads the target's files. Leaving the panel stops waiting.
 */
export function useDebugger<K extends string>(namespace: string, pod: string, cluster: string | undefined) {
  const [busy, setBusy] = useState<K | null>(null);
  const [problem, setProblem] = useState<{ reason: string; hint?: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const start = async (what: K, target: string | undefined, then: (name: string, reads?: boolean) => void) => {
    if (!target || busy) return;
    abort.current?.abort();
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBusy(what);
    setProblem(null);
    try {
      let reads: boolean | undefined;
      const name = await debugContainerFor(namespace, pod, target, ctrl.signal, cluster, {
        onAdded: (_name, r) => { reads = r; },
        onReused: (_name, r) => { reads = r; },
      });
      // Said once it's ready, so the toast is still up when its shell or files open.
      warnDebuggerCantRead(name, target, reads !== false);
      then(name, reads);
    } catch (e: unknown) {
      if (!ctrl.signal.aborted) setProblem(debugFailure(e));
    } finally {
      if (!ctrl.signal.aborted) setBusy(null);
    }
  };

  return { busy, problem, start };
}
