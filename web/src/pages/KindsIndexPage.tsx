// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * /resources: every kind the cluster serves, what kubectl calls it, and
 * whether it's namespaced, like kubectl api-resources.
 */
import { useMemo, useRef } from "react";
import { Link } from "react-router";

import { DiscoveryNotice } from "@/components/resource-list/UnknownKind";
import { useDraftSearchParam } from "@/hooks/useDraftSearchParam";
import { useFilterFocus } from "@/hooks/useFilterFocus";
import { t } from "@/i18n";
import { CATEGORIES } from "@/kinds/builtin";
import { listHref } from "@/kinds/paths";
import type { KindDef } from "@/kinds/types";
import { useKindRegistry } from "@/kinds/useKindRegistry";

export default function KindsIndexPage() {
  const registry = useKindRegistry();
  // The box follows every keystroke; the address follows once typing rests.
  const { draft: query, setDraft: setQuery } = useDraftSearchParam("q");
  const ref = useRef<HTMLInputElement>(null);
  useFilterFocus(ref);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (k: KindDef) => !q || [k.id, k.kind, k.group, ...k.shortNames].some((s) => s.toLowerCase().includes(q));
    return CATEGORIES.map((category) => ({
      category,
      kinds: registry.kinds.filter((k) => k.category === category && match(k)).sort((a, b) => (a.builtin === b.builtin ? a.kind.localeCompare(b.kind) : a.builtin ? -1 : 1)),
    })).filter((g) => g.kinds.length > 0);
  }, [registry.kinds, query]);

  return (
    <div className="max-w-5xl space-y-5">
      <header className="space-y-1">
        <h1 className="text-lg font-semibold text-content">{t("kindsIndex.title")}</h1>
        <p className="text-sm text-content-secondary">{t("kindsIndex.subtitle", { count: registry.kinds.length })}</p>
      </header>
      <DiscoveryNotice />
      <input
        ref={ref}
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t("kindsIndex.filter")}
        aria-label={t("kindsIndex.filter")}
        className="kg-input h-8 w-full max-w-md px-3 text-sm"
      />
      {groups.length === 0 && <p className="text-sm text-content-secondary">{t("kindsIndex.none", { query })}</p>}
      {groups.map((g) => (
        <section key={g.category} aria-labelledby={`kinds-${g.category}`}>
          <h2 id={`kinds-${g.category}`} className="mb-2 text-sm font-semibold text-content">{t(`kindCategory.${g.category}`)}</h2>
          {/* Four columns where they fit; narrower, two lines a kind: its name and scope, then what kubectl calls it. */}
          <div className="@container overflow-hidden rounded-lg border border-border">
            {g.kinds.map((k) => (
              <Link key={k.id} to={listHref(k)} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 border-b border-border/60 px-3 py-2 text-sm last:border-b-0 hover:bg-surface-hover @xl:grid-cols-[minmax(10rem,1.2fr)_minmax(10rem,1.5fr)_minmax(6rem,0.8fr)_6rem] @xl:gap-3">
                <span className="flex min-w-0 items-center gap-2">
                  <k.icon className="size-4 shrink-0 text-content-tertiary" aria-hidden />
                  <span className="truncate text-content">{k.kind}</span>
                </span>
                <span className="truncate font-mono text-xs text-content-secondary @max-xl:col-start-1 @max-xl:row-start-2 @max-xl:pl-6">{k.id}</span>
                <span className="truncate font-mono text-xs text-content-tertiary @max-xl:col-start-2 @max-xl:row-start-2 @max-xl:text-right">{k.shortNames.join(", ")}</span>
                <span className="text-xs text-content-tertiary @max-xl:col-start-2 @max-xl:row-start-1 @max-xl:text-right">{k.namespaced ? t("kindsIndex.namespaced") : t("kindsIndex.clusterScoped")}</span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
