// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Change the address's search params starting from what the last change
 * left. react-router's setSearchParams(fn) hands fn the params of the render
 * it was made in, so two changes in one event (a tab and its sub-tab, say)
 * would both start from the old address, and the second would undo the first.
 */
import { useCallback } from "react";
import { type NavigateOptions, useSearchParams } from "react-router";

// The search a change in this task produced, and the one it started from.
let pending: { from: string; to: string } | null = null;

export function useUpdateSearchParams(): (update: (params: URLSearchParams) => void, options?: NavigateOptions) => void {
  const [searchParams, setSearchParams] = useSearchParams();
  return useCallback((update, options) => {
    const from = searchParams.toString();
    const next = new URLSearchParams(pending?.from === from ? pending.to : from);
    update(next);
    // Changes made in the same event build on each other; by the next one
    // the address has caught up.
    if (!pending) queueMicrotask(() => { pending = null; });
    pending = { from, to: next.toString() };
    setSearchParams(next, options);
  }, [searchParams, setSearchParams]);
}
