// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Syncs a tab value with a URL search-param so that:
 * - Deep-linking to `?tab=terminal` (or any valid value) works on first load.
 * - Other search params on the URL are preserved when the tab changes.
 * - With `pushHistory`, back and forward move between visited tabs.
 */
import { useCallback } from "react";
import { useSearchParams } from "react-router";

import { useUpdateSearchParams } from "./useUpdateSearchParams";

interface UseTabSearchParamOptions {
  /**
   * If `true`, each tab change pushes a history entry (back button returns to
   * the previous tab). If `false` (default), history is replaced so the back
   * button takes the user to the previous page - the pattern used by most
   * dashboards (GitHub, AWS Console, GCP).
   */
  pushHistory?: boolean;
}

/**
 * A `useState`‑style tuple that keeps a specific URL search‑param in sync.
 *
 * @param paramName  - the search‑param key (usually `"tab"`)
 * @param fallback   - the default value when the param is missing or invalid
 * @param validValues - optional set/array of accepted values; invalid ones fall
 *                      back to `fallback` so stale bookmarks don't break.
 * @param options    - optional behavior tweaks (e.g. `pushHistory`)
 */
export function useTabSearchParam<T extends string>(
  paramName: string,
  fallback: T,
  validValues?: readonly T[],
  options?: UseTabSearchParamOptions,
): [T, (next: T) => void] {
  const [searchParams] = useSearchParams();
  const update = useUpdateSearchParams();
  const replace = !(options?.pushHistory ?? false);

  const raw = searchParams.get(paramName) as T | null;
  const isValid = raw !== null && (!validValues || (validValues as readonly string[]).includes(raw));
  const value: T = isValid ? raw : fallback;

  const setValue = useCallback(
    (next: T) => {
      update(
        (updated) => {
          if (next === fallback) {
            // Keep the URL clean - omit the param when it equals the default.
            updated.delete(paramName);
          } else {
            updated.set(paramName, next);
          }
        },
        // Replace by default so "back" navigates to the previous *page*, not
        // the previous tab. Opt in to push when tab changes are significant
        // enough to warrant individual history entries.
        { replace },
      );
    },
    [update, paramName, fallback, replace],
  );

  return [value, setValue];
}
