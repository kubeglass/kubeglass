// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * When a resource list is empty (e.g. "No pods found"), this component
 * suggests other namespaces that have resources, so the user can quickly
 * switch instead of hunting around manually. Especially useful for
 * namespace-scoped users who might be on the wrong namespace.
 */

import { ArrowRight } from "lucide-react";
import { memo } from "react";

import { useNamespaces } from "@/hooks/kube-query/resource-hooks";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
// Main component

interface NamespaceSuggestionsProps {
  /** Maximum suggestions to show. */
  limit?: number;
  className?: string;
}

export const NamespaceSuggestions = memo(function NamespaceSuggestions({
  limit = 5,
  className,
}: NamespaceSuggestionsProps) {
  const currentNamespace = useAppStore((s) => s.currentNamespace);
  const setCurrentNamespace = useAppStore((s) => s.setCurrentNamespace);
  const { data: namespaces } = useNamespaces();

  // Only show suggestions when filtering by a specific namespace.
  if (!currentNamespace || currentNamespace === "all") return null;
  if (!namespaces || namespaces.length <= 1) return null;

  const suggestions = namespaces
    .filter((ns) => ns.metadata?.name !== currentNamespace)
    .slice(0, limit);

  if (suggestions.length === 0) return null;

  return (
    <div className={cn("mt-3", className)}>
      <p className="text-xs text-content-tertiary mb-2">
        {t("namespaceSuggestions.tryAnotherNamespace")}
      </p>
      <div className="flex flex-wrap gap-1.5">
        {suggestions.map((ns) => {
          const name = ns.metadata?.name;
          if (!name) return null;
          return (
            <button
              key={name}
              type="button"
              onClick={() => setCurrentNamespace(name)}
              className={cn(
                "inline-flex items-center gap-1 rounded-md px-2 py-1",
                "bg-surface-inset text-xs font-mono text-content-secondary",
                "hover:bg-accent-subtle hover:text-accent",
                "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
                "transition-colors",
              )}
            >
              {name}
              <ArrowRight className="size-3 opacity-50" aria-hidden />
            </button>
          );
        })}
        {currentNamespace !== "all" && (
          <button
            type="button"
            onClick={() => setCurrentNamespace("all")}
            className={cn(
              "inline-flex items-center gap-1 rounded-md px-2 py-1",
              "bg-surface-inset text-xs text-content-secondary",
              "hover:bg-accent-subtle hover:text-accent",
              "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
              "transition-colors",
            )}
          >
            {t("common.allNamespaces")}
            <ArrowRight className="size-3 opacity-50" aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
});
