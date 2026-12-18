// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A search param a text box edits, such as a list's ?q filter. The box
 * shows a local draft that follows every keystroke; the address follows
 * once typing rests. Bound to the param itself, the box would show what the
 * router last rendered, which lags behind fast typing (navigations render
 * as transitions), so letters went missing: "api-gateway" became "aatey".
 *
 * The draft follows the address when it changes from elsewhere, such as
 * back and forward, or a link with another ?q.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { useLatest } from "./useLatest";
import { useSearchParam } from "./useSearchParam";

/** How long typing rests before the address follows. */
export const DRAFT_DELAY_MS = 150;

/**
 * The rest for a search the server runs: people type a key every 200 to
 * 300 ms, and a word should be one request, not one per letter.
 */
export const SERVER_SEARCH_DELAY_MS = 400;

export interface DraftSearchParam {
  /** What the box shows and the page filters by. */
  draft: string;
  /** Sets the draft; the address follows after a pause, at once when cleared. */
  setDraft: (value: string) => void;
  /** The address's value, for what shouldn't follow every keystroke (a server request). */
  committed: string;
}

export function useDraftSearchParam(name: string, delay = DRAFT_DELAY_MS): DraftSearchParam {
  const [committed, setCommitted] = useSearchParam(name);
  const [draft, setDraftState] = useState(committed);
  // The value this hook last wrote to the address, and the address's value
  // the draft last matched: a change to anything else came from elsewhere.
  const [written, setWritten] = useState(committed);
  const [seen, setSeen] = useState(committed);
  // How many changes from elsewhere the draft has taken: a write still due
  // from before one is dropped, as the draft shows the address's value now.
  const [taken, setTaken] = useState(0);
  if (committed !== seen) {
    setSeen(committed);
    if (committed !== written) {
      setWritten(committed);
      setDraftState(committed);
      setTaken((n) => n + 1);
    }
  }

  // The latest setter: a timer set before the address changed must not
  // write the params it was made with.
  const write = useLatest((value: string) => {
    setWritten(value);
    if (value !== committed) setCommitted(value);
  });
  const takenNow = useLatest(taken);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const setDraft = useCallback((value: string) => {
    setDraftState(value);
    clearTimeout(timer.current);
    if (value === "") {
      write.current(value);
      return;
    }
    // Unless the draft took a change from elsewhere (Back, a preset picked)
    // meanwhile. The hook's own writes don't count, also those the router
    // hasn't rendered yet when the next key comes.
    const before = takenNow.current;
    timer.current = setTimeout(() => {
      if (takenNow.current === before) write.current(value);
    }, delay);
  }, [write, takenNow, delay]);

  return { draft, setDraft, committed };
}

/** The parameters of the list filters on screen other than ?q, the newest last (useListFilterParam). */
const shownFilters: string[] = [];

/**
 * The address parameter the filter of the list on screen keeps its text
 * in, which the terminal's :filter sets: ?q, unless a list with a
 * parameter of its own is shown, such as one of a page's several views.
 */
export function shownFilterParam(): string {
  return shownFilters.at(-1) ?? "q";
}

/**
 * useDraftSearchParam for the filter of a list that keeps it in a
 * parameter of its own (GitOps' Clusters view: q-clusters), so that
 * :filter sets that one while the list is on screen.
 */
export function useListFilterParam(name: string, delay = DRAFT_DELAY_MS): DraftSearchParam {
  useEffect(() => {
    shownFilters.push(name);
    return () => {
      const at = shownFilters.lastIndexOf(name);
      if (at >= 0) shownFilters.splice(at, 1);
    };
  }, [name]);
  return useDraftSearchParam(name, delay);
}
