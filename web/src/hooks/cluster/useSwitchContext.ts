// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";

import { switchContext } from "@/lib/context";

/** Switches the session's cluster, clearing data cached for the old one. */
export function useSwitchContext() {
  const queryClient = useQueryClient();
  const [switching, setSwitching] = useState<string | null>(null);
  const switchTo = useCallback(async (name: string) => {
    setSwitching(name);
    try {
      return await switchContext(name, queryClient);
    } finally {
      setSwitching(null);
    }
  }, [queryClient]);
  return { switchTo, switching };
}
