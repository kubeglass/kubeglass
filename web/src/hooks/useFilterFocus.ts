// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Focuses filterRef on the global `/` shortcut. */
import { type RefObject, useEffect } from "react";

import { focusOwnsKeys } from "@/lib/key-scope";

export function useFilterFocus(filterRef: RefObject<HTMLInputElement | null>): void {
  useEffect(() => {
    // A view with its own `/` (the log viewer's filter) keeps it.
    const focusFilter = () => { if (!focusOwnsKeys()) filterRef.current?.focus(); };
    window.addEventListener("kubeglass:focus-filter", focusFilter);
    return () => window.removeEventListener("kubeglass:focus-filter", focusFilter);
  }, [filterRef]);
}
