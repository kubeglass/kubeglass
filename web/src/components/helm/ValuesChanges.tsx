// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The values that differ between two sets: each path with its old and new value. */
import { useMemo } from "react";

import { t } from "@/i18n";
import { formatValue, valueChanges, type Values } from "@/lib/helm-values";
import { cn } from "@/lib/utils";

const kindStyle = {
  added: "text-status-success",
  changed: "text-status-warning",
  removed: "text-status-error",
} as const;

export function ValuesChanges({ before, after, label, empty }: {
  before: Values;
  after: Values;
  /** What is compared, for screen readers. */
  label: string;
  /** Said when nothing differs. */
  empty: string;
}) {
  const changes = useMemo(() => valueChanges(before, after), [before, after]);
  if (changes.length === 0) return <p className="px-4 py-3 text-xs text-content-tertiary">{empty}</p>;
  return (
    <ul className="divide-y divide-border" aria-label={label}>
      {changes.map((c) => (
        <li key={c.path} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-4 py-2 font-mono text-xs">
          <span className={cn("w-16 shrink-0 font-sans font-medium", kindStyle[c.kind])}>{t(`helmValues.${c.kind}`)}</span>
          <span className="min-w-0 break-all text-content">{c.path}</span>
          <span className="min-w-0 basis-full break-all text-content-secondary sm:basis-auto">
            {c.kind === "changed" && <><del className="text-status-error">{formatValue(c.before)}</del>{" → "}<ins className="text-status-success no-underline">{formatValue(c.after)}</ins></>}
            {c.kind === "added" && <ins className="text-status-success no-underline">{formatValue(c.after)}</ins>}
            {c.kind === "removed" && <del className="text-status-error">{formatValue(c.before)}</del>}
          </span>
        </li>
      ))}
    </ul>
  );
}
