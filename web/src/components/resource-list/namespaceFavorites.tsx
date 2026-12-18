// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Favorite namespaces, nine in all, on keys 1 to 9 (0 lists every
 * namespace): the starred ones, then the ones picked lately. As in k9s, a
 * namespace keeps its number, so a key picks the same one each time
 * (appStore's setCurrentNamespace). The list shows them beside its filter
 * and the namespace picker numbers them.
 */
import { memo, useEffect, useMemo } from "react";

import { keyIsElsewhere } from "@/components/data-list/useListKeyboard";
import { useNamespaces } from "@/hooks/kube-query/resource-hooks";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

const NONE: string[] = [];

/** As many as keys 1-9 reach. */
const FAVORITES = 9;

/**
 * Up to nine namespaces: the starred first, in the order starred, then the
 * ones picked lately, in the order first used. With known, only namespaces
 * the cluster has.
 */
export function namespaceFavorites(starred: readonly string[], recent: readonly string[], known?: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const ns of [...starred, ...recent]) {
    if (out.length >= FAVORITES) break;
    if (!ns || ns === "all" || out.includes(ns) || (known && !known.has(ns))) continue;
    out.push(ns);
  }
  return out;
}

/** The current cluster's favorite namespaces; key n picks the one at n - 1. */
export function useNamespaceFavorites(): string[] {
  const starred = useAppStore((s) => s.pinnedNamespaces);
  const recent = useAppStore((s) => s.recentNamespaces?.[s.currentContext] ?? NONE);
  const { data: namespaces } = useNamespaces();
  const known = useMemo(() => (namespaces?.length ? new Set(namespaces.map((n) => n.metadata?.name ?? "")) : undefined), [namespaces]);
  return useMemo(() => namespaceFavorites(starred, recent, known), [starred, recent, known]);
}

/** Keys 0 to 9 pick all namespaces and the favorites, while enabled. */
export function useNamespaceKeys(favorites: readonly string[], enabled: boolean): void {
  const setCurrentNamespace = useAppStore((s) => s.setCurrentNamespace);
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (!/^[0-9]$/.test(e.key) || e.ctrlKey || e.metaKey || e.altKey || keyIsElsewhere(e)) return;
      const ns = e.key === "0" ? "all" : favorites[Number(e.key) - 1];
      if (!ns) return;
      e.preventDefault();
      setCurrentNamespace(ns);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [favorites, enabled, setCurrentNamespace]);
}

/** "0 all · 1 shop · 2 kube-system": the namespaces the number keys pick, as buttons. */
export const NamespaceChips = memo(function NamespaceChips({ favorites, current, onPick, className }: {
  favorites: readonly string[];
  current: string;
  onPick: (namespace: string) => void;
  className?: string;
}) {
  // On All namespaces with no favorites, "0 all" alone would change nothing; key 0 still works.
  if (favorites.length === 0 && current === "all") return null;
  const chips = [{ ns: "all", label: t("resourceList.namespaceChips.all") }, ...favorites.map((ns) => ({ ns, label: ns }))];
  return (
    <div role="group" aria-label={t("resourceList.namespaceChips.label")} className={cn("flex min-w-0 items-center gap-1 overflow-x-auto", className)}>
      {chips.map((c, i) => {
        const active = c.ns === current;
        return (
          <button
            key={c.ns}
            type="button"
            aria-pressed={active}
            aria-keyshortcuts={String(i)}
            title={t("resourceList.namespaceChips.key", { key: i })}
            onClick={() => onPick(c.ns)}
            className={cn(
              "inline-flex h-7 max-w-48 shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors",
              active ? "border-accent bg-accent-muted text-accent" : "border-border text-content-secondary hover:border-border-secondary hover:text-content",
            )}
          >
            <kbd className={cn("font-mono tabular-nums", active ? "text-accent" : "text-content-tertiary")} aria-hidden>{i}</kbd>
            <span className={cn("truncate", c.ns !== "all" && "font-mono")}>{c.label}</span>
          </button>
        );
      })}
    </div>
  );
});
