// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Shown in the namespace picker when the filter matches nothing or the user
 * cannot list namespaces. Lets the user add a namespace by name; it is saved
 * as an allowed namespace for the current cluster.
 */
import { Plus } from "lucide-react";
import { memo } from "react";

import { t, Trans } from "@/i18n";
import { isNamespaceName } from "@/lib/namespace-name";
import { cn } from "@/lib/utils";

/**
 * The typed name the picker offers to use ("Use kg-news"), which Enter
 * picks too: when the list can't be read or is the user's own, nothing in
 * it matches, and the name is a namespace's.
 */
export function namespaceToAdd(filter: string, forbidden: boolean, limited: boolean, matches: number): string | undefined {
  const name = filter.trim();
  return (forbidden || limited) && matches === 0 && isNamespaceName(name) ? name : undefined;
}

interface NamespacePickerFallbackProps {
  filter: string;
  /** Listing namespaces returned 403 for this user. */
  forbidden: boolean;
  /** The cluster already has allowed namespaces, so the list is the user's own. */
  limited: boolean;
  /** Number of namespaces the filter matched. */
  matches: number;
  onAdd: (name: string) => void;
  size?: "sm" | "md";
}

export const NamespacePickerFallback = memo(function NamespacePickerFallback({
  filter,
  forbidden,
  limited,
  matches,
  onAdd,
  size = "sm",
}: NamespacePickerFallbackProps) {
  const name = filter.trim();
  // Adding limits the picker and all-namespace views to the allowed set, so
  // only offer it when the full list is unavailable or already limited.
  const canAdd = !!namespaceToAdd(filter, forbidden, limited, matches);
  const text = size === "sm" ? "text-xs" : "text-sm";

  if (matches > 0) return null;
  if (!name && !forbidden) return null;

  return (
    <div className={cn("px-3 py-3 space-y-2", text)}>
      {forbidden && !name && (
        <p className="text-content-tertiary">
          {t("namespacePicker.forbidden")}
        </p>
      )}
      {name && !canAdd && (
        <p className="text-content-tertiary text-center">{t("namespacePicker.noMatch", { name })}</p>
      )}
      {canAdd && (
        <button
          type="button"
          data-ns-option
          onClick={() => onAdd(name)}
          className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left hover:bg-surface-inset text-content cursor-pointer"
        >
          <Plus className="w-3 h-3 shrink-0 text-accent" />
          <span className="truncate">
            <Trans k="namespacePicker.use" values={{ name: <span className="font-mono">{name}</span> }} />
          </span>
        </button>
      )}
      {canAdd && (
        <p className="text-content-tertiary">
          {t("namespacePicker.savedHint")}
        </p>
      )}
    </div>
  );
});
