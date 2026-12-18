// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Find an object on the map by name, kind or namespace. A combobox: the
 * arrow keys go through the matches, Enter takes the map to one, Escape
 * clears. "/" focuses it from anywhere on the page.
 */
import { Search } from "lucide-react";
import { type ElementType, type KeyboardEvent, memo, type RefObject, useId, useState } from "react";

import { t } from "@/i18n";
import { TONE_TEXT } from "@/kinds/status";
import { hasProblem } from "@/lib/map/chains";
import type { MapNode } from "@/lib/map/types";
import { cn } from "@/lib/utils";

import { kindLabel, reasonText } from "./nodeText";

/** How many matches the list shows. */
export const SHOWN_MATCHES = 8;

/** The nodes query finds: every word in the name, kind or namespace. */
export function searchNodes(nodes: readonly MapNode[], query: string): MapNode[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  return nodes.filter((n) => {
    const hay = `${n.name} ${n.kind} ${kindLabel(n.kind)} ${n.namespace ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  }).sort((a, b) => Number(b.name.toLowerCase().startsWith(words[0]!)) - Number(a.name.toLowerCase().startsWith(words[0]!)) || a.name.localeCompare(b.name));
}

export const MapSearch = memo(function MapSearch({ query, onQuery, matches, onPick, inputRef, iconFor }: {
  query: string;
  onQuery: (q: string) => void;
  matches: readonly MapNode[];
  onPick: (id: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  iconFor: (n: MapNode) => ElementType;
}) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const shown = matches.slice(0, SHOWN_MATCHES);
  const expanded = open && query.trim() !== "";
  const at = Math.min(highlight, Math.max(shown.length - 1, 0));
  const optionId = (i: number) => `${listId}-${i}`;

  const pick = (n: MapNode | undefined) => {
    if (!n) return;
    onPick(n.id);
    setOpen(false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case "ArrowDown":
        setOpen(true);
        setHighlight(Math.min(at + 1, shown.length - 1));
        break;
      case "ArrowUp":
        setHighlight(Math.max(at - 1, 0));
        break;
      case "Enter":
        pick(shown[at]);
        break;
      case "Escape":
        if (expanded) setOpen(false);
        else onQuery("");
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  return (
    <div className="relative min-w-[12rem] max-w-sm flex-1">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-content-tertiary" aria-hidden />
      <input
        ref={inputRef}
        type="search"
        role="combobox"
        aria-label={t("map.search.label")}
        aria-expanded={expanded}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={expanded && shown.length > 0 ? optionId(at) : undefined}
        value={query}
        placeholder={t("map.search.placeholder")}
        onChange={(e) => {
          onQuery(e.target.value);
          setOpen(true);
          setHighlight(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        className="kg-input h-8 w-full pl-8 pr-8 text-sm"
      />
      <kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-border px-1 text-xs text-content-tertiary">/</kbd>
      <ul
        id={listId}
        role="listbox"
        aria-label={t("map.search.label")}
        hidden={!expanded}
        className="absolute left-0 right-0 top-full z-40 mt-1 max-h-80 overflow-auto rounded-lg border border-border bg-surface-elevated py-1 shadow-dropdown"
      >
        {shown.length === 0 ? (
          <li role="presentation" className="px-3 py-2 text-xs text-content-tertiary">{t("map.search.none")}</li>
        ) : shown.map((n, i) => {
          const Icon = iconFor(n);
          return (
            // The input has the keyboard (aria-activedescendant); a click picks.
            // eslint-disable-next-line jsx-a11y/click-events-have-key-events
            <li
              key={n.id}
              id={optionId(i)}
              role="option"
              aria-selected={i === at}
              // Keeps the focus in the input, so the list doesn't close before the click.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(n)}
              onMouseEnter={() => setHighlight(i)}
              className={cn("flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm", i === at && "bg-surface-hover")}
            >
              <Icon className="size-3.5 shrink-0 text-content-tertiary" aria-hidden />
              <span className="min-w-0 truncate font-mono text-content">{n.name}</span>
              <span className="shrink-0 text-xs text-content-tertiary">{kindLabel(n.kind)}{n.namespace ? ` · ${n.namespace}` : ""}</span>
              {hasProblem(n) && <span className={cn("ml-auto shrink-0 text-xs", TONE_TEXT[n.problem!.summary.tone])}>{reasonText(n)}</span>}
            </li>
          );
        })}
        {matches.length > shown.length && (
          <li role="presentation" className="px-3 py-1.5 text-xs text-content-tertiary">{t("map.search.more", { count: matches.length - shown.length })}</li>
        )}
      </ul>
    </div>
  );
});
