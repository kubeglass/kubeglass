// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * General-purpose hook for syncing any string value with a URL search param.
 * Always replaces the history entry so rapid filter changes don't pollute
 * the back-button stack.
 */
import { useCallback } from "react";
import { useSearchParams } from "react-router";

import { useUpdateSearchParams } from "./useUpdateSearchParams";

/**
 * Sync a single URL search-param with React state.
 *
 * @param paramName - the search-param key (e.g. `"severity"`, `"sort"`)
 * @param fallback  - the default value when the param is absent
 * @param options   - `push: true` to create a history entry per change
 */
export function useSearchParam(
  paramName: string,
  fallback: string = "",
  options?: { push?: boolean },
): [string, (next: string) => void] {
  const [searchParams] = useSearchParams();
  const update = useUpdateSearchParams();
  const replace = !(options?.push ?? false);

  const value = searchParams.get(paramName) ?? fallback;

  const setValue = useCallback(
    (next: string) => {
      update(
        (updated) => {
          if (next === fallback || next === "") {
            updated.delete(paramName);
          } else {
            updated.set(paramName, next);
          }
        },
        { replace },
      );
    },
    [update, paramName, fallback, replace],
  );

  return [value, setValue];
}

/**
 * Sync a boolean URL search-param (toggle filters, flags, etc.)
 * Absent = fallback. Present = "1" for true, absent for false.
 */
export function useBoolSearchParam(
  paramName: string,
  fallback: boolean = false,
): [boolean, (next: boolean) => void] {
  const [searchParams] = useSearchParams();
  const update = useUpdateSearchParams();

  const raw = searchParams.get(paramName);
  const value = raw !== null ? raw === "1" : fallback;

  const setValue = useCallback(
    (next: boolean) => {
      update(
        (updated) => {
          if (next === fallback) {
            updated.delete(paramName);
          } else {
            updated.set(paramName, next ? "1" : "0");
          }
        },
        { replace: true },
      );
    },
    [update, paramName, fallback],
  );

  return [value, setValue];
}
