// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * TerminalSearch - Inline find bar for an xterm.js terminal session.
 *
 * Wraps the xterm SearchAddon with a styled input, prev/next
 * navigation, case-sensitivity toggle, regex mode switch,
 * match count indicator ("N of M"), and a scrollbar gutter
 * showing colored ticks for match positions.
 */
import type { SearchAddon } from "@xterm/addon-search";
import { CaseSensitive, ChevronDown, ChevronUp, Regex, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
interface SearchResults {
  resultIndex: number;
  resultCount: number;
}

interface TerminalSearchProps {
  searchAddon: SearchAddon | null;
  onClose: () => void;
  visible: boolean;
}

export function TerminalSearch({ searchAddon, onClose, visible }: TerminalSearchProps) {
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [lastResults, setResults] = useState<SearchResults | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Subscribe to search result changes from the SearchAddon.
  // onDidChangeResults is available in @xterm/addon-search 0.16+.
  useEffect(() => {
    if (!searchAddon) return;
    const disposable = searchAddon.onDidChangeResults((e: SearchResults) => {
      setResults(e);
    });
    return () => disposable.dispose();
  }, [searchAddon]);

  // An empty query has no results, whatever the last search reported.
  const results = query ? lastResults : null;

  useEffect(() => {
    if (visible) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [visible]);

  const doSearch = useCallback(
    (direction: "next" | "prev" = "next") => {
      if (!searchAddon || !query) {
        return;
      }
      const opts = {
        caseSensitive,
        regex: useRegex,
        incremental: direction === "next",
      };
      if (direction === "next") {
        searchAddon.findNext(query, opts);
      } else {
        searchAddon.findPrevious(query, opts);
      }
    },
    [searchAddon, query, caseSensitive, useRegex]
  );

  useEffect(() => {
    if (query) {
      doSearch("next");
    } else {
      searchAddon?.clearDecorations();
    }
  }, [query, caseSensitive, useRegex, doSearch, searchAddon]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      searchAddon?.clearDecorations();
      onClose();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) {
        doSearch("prev");
      } else {
        doSearch("next");
      }
    }
  };

  const matchLabel = (() => {
    if (!query) return null;
    if (!results || results.resultCount === 0) {
      return { text: t("terminalSearch.noResults"), isError: true };
    }
    return {
      text: t("terminalSearch.of", { value: results.resultIndex + 1, resultCount: results.resultCount }),
      isError: false,
    };
  })();

  if (!visible) return null;

  return (
    <div className="kg-dropdown-surface absolute top-0 right-0 z-20 flex items-center gap-1 px-2 py-1 m-1 bg-surface-elevated border border-border rounded-lg shadow-dropdown animate-fade-in">
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={t("terminalSearch.search")}
        aria-label={t("terminalSearch.searchTerminal")}
        className="w-48 h-6 px-2 text-xs bg-surface border border-border rounded text-content placeholder:text-content-tertiary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
      />

      <button
        onClick={() => setCaseSensitive(!caseSensitive)}
        className={cn(
          "inline-flex items-center justify-center w-6 h-6 rounded transition-colors",
          caseSensitive
            ? "bg-accent-muted text-accent"
            : "text-content-tertiary hover:text-content-secondary hover:bg-surface-inset"
        )}
        title={t("terminalSearch.caseSensitive")}
        aria-label={t("terminalSearch.caseSensitive")}
        aria-pressed={caseSensitive}
      >
        <CaseSensitive className="w-3.5 h-3.5" />
      </button>

      <button
        onClick={() => setUseRegex(!useRegex)}
        className={cn(
          "inline-flex items-center justify-center w-6 h-6 rounded transition-colors",
          useRegex
            ? "bg-accent-muted text-accent"
            : "text-content-tertiary hover:text-content-secondary hover:bg-surface-inset"
        )}
        title={t("terminalSearch.regularExpression")}
        aria-label={t("terminalSearch.regularExpression")}
        aria-pressed={useRegex}
      >
        <Regex className="w-3.5 h-3.5" />
      </button>

      {/* Match count indicator */}
      {matchLabel && (
        <span
          className={cn(
            "text-xs tabular-nums whitespace-nowrap min-w-[3.5rem] text-center select-none",
            matchLabel.isError ? "text-status-error" : "text-content-secondary"
          )}
          aria-live="polite"
          aria-atomic="true"
        >
          {matchLabel.text}
        </span>
      )}

      <div className="w-px h-4 bg-border" />

      <button
        onClick={() => doSearch("prev")}
        disabled={!results || results.resultCount === 0}
        className={cn(
          "inline-flex items-center justify-center w-6 h-6 rounded transition-colors",
          results && results.resultCount > 0
            ? "text-content-tertiary hover:text-content-secondary hover:bg-surface-inset"
            : "text-content-tertiary/40 cursor-not-allowed"
        )}
        title={t("terminalSearch.previousMatchShiftEnter")}
        aria-label={t("terminalSearch.previousMatch")}
      >
        <ChevronUp className="w-3.5 h-3.5" />
      </button>

      <button
        onClick={() => doSearch("next")}
        disabled={!results || results.resultCount === 0}
        className={cn(
          "inline-flex items-center justify-center w-6 h-6 rounded transition-colors",
          results && results.resultCount > 0
            ? "text-content-tertiary hover:text-content-secondary hover:bg-surface-inset"
            : "text-content-tertiary/40 cursor-not-allowed"
        )}
        title={t("terminalSearch.nextMatchEnter")}
        aria-label={t("terminalSearch.nextMatch")}
      >
        <ChevronDown className="w-3.5 h-3.5" />
      </button>

      <div className="w-px h-4 bg-border" />

      <button
        onClick={() => {
          searchAddon?.clearDecorations();
          setResults(null);
          onClose();
        }}
        className="inline-flex items-center justify-center w-6 h-6 rounded text-content-tertiary hover:text-content-secondary hover:bg-surface-inset transition-colors"
        title={t("terminalSearch.closeEsc")}
      >
        <X className="w-3.5 h-3.5" />
      </button>

      {/* Scrollbar gutter - thin vertical bar with match-position ticks */}
      <MatchGutter results={results} />
    </div>
  );
}

/**
 * Renders a thin vertical bar on the far-right of the search overlay
 * with colored ticks representing the position of each match within
 * the terminal scrollback. Ticks are distributed evenly based on
 * `resultIndex / resultCount` to approximate scrollbar positions.
 */
function MatchGutter({ results }: { results: SearchResults | null }) {
  if (!results || results.resultCount === 0) return null;

  const count = results.resultCount;
  const currentIdx = results.resultIndex;
  // Cap visible ticks to avoid rendering thousands of DOM nodes.
  const maxTicks = Math.min(count, 200);
  const step = count <= maxTicks ? 1 : count / maxTicks;

  const ticks: number[] = [];
  for (let i = 0; i < maxTicks; i++) {
    ticks.push(Math.round(i * step));
  }

  return (
    <div
      className="absolute right-0 top-0 bottom-0 w-1.5 rounded-r-lg overflow-hidden pointer-events-none"
      aria-hidden="true"
    >
      <div className="relative h-full w-full bg-surface-inset/40">
        {ticks.map((tickIdx) => {
          const pct = count > 1 ? (tickIdx / (count - 1)) * 100 : 50;
          const isCurrent = tickIdx === currentIdx;
          return (
            <div
              key={tickIdx}
              className={cn(
                "absolute left-0 right-0 h-px",
                isCurrent ? "bg-accent" : "bg-accent/40"
              )}
              style={{ top: `${pct}%` }}
            />
          );
        })}
      </div>
    </div>
  );
}
