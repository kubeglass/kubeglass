// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The page's log view in the address (LogView): what it says when the
 * viewer opens, writing what the reader picks back (replacing the entry,
 * so Back leaves the logs rather than undoing a filter), and links to lines.
 */
import { useCallback, useMemo } from "react";
import { useHref, useLocation, useSearchParams } from "react-router";

import { useLatest } from "@/hooks/useLatest";

import { lineSearch, type LogView, logViewFrom, writeLogView } from "./log-model";

export interface LogAddress {
  /**
   * The view the address has now. A viewer reads it as it opens, so one that
   * opens again on the same page (merged, side by side, merged) starts from
   * what the address says then, not from what it said when the page opened.
   */
  read: () => LogView;
  /** Puts the view in the address. */
  save: (view: LogView) => void;
  /**
   * The address of this view around the time of the line written at: a
   * link to the line, under the base path, for an <a href> and to copy.
   */
  lineHref: (at: number) => string;
}

export function useLogAddress(): LogAddress {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const read = useCallback(() => logViewFrom(params), [params]);
  const latest = useLatest({ params, setParams });
  const save = useCallback((view: LogView) => {
    const { params: now, setParams: set } = latest.current;
    const next = new URLSearchParams(now);
    writeLogView(next, view);
    if (next.toString() !== now.toString()) set(next, { replace: true });
  }, [latest]);
  const { pathname, search } = location;
  // The page's address with the router's basename (the base path).
  const page = useHref({ pathname });
  const lineHref = useCallback((at: number) => `${page}${lineSearch(search, at)}`, [page, search]);
  return useMemo(() => ({ read, save, lineHref }), [read, save, lineHref]);
}
