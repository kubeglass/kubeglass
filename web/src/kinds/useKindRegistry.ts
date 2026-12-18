// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useMemo } from "react";

import { useAPIGroups } from "@/hooks/kube-query/resource-hooks";

import { BUILTIN_EXTRAS } from "./columns";
import { buildRegistry, type KindRegistry, setCurrentRegistry } from "./registry";

/** The registry for the current cluster, rebuilt when discovery changes. */
export function useKindRegistry(): KindRegistry {
  const { data } = useAPIGroups();
  return useMemo(() => {
    const reg = buildRegistry(data, BUILTIN_EXTRAS);
    setCurrentRegistry(reg);
    return reg;
  }, [data]);
}
