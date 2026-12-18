// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Hand-written columns and actions by kind id. Kinds without columns show
 * the API server's printer columns, the same ones kubectl get prints.
 */
import type { KindExtras } from "../types";
import { ACCESS_EXTRAS } from "./access";
import { CLUSTER_EXTRAS } from "./cluster";
import { CONFIG_EXTRAS } from "./config";
import { NETWORK_EXTRAS } from "./network";
import { STORAGE_EXTRAS } from "./storage";
import { WORKLOAD_EXTRAS } from "./workloads";

export const BUILTIN_EXTRAS: Record<string, KindExtras> = {
  ...WORKLOAD_EXTRAS,
  ...NETWORK_EXTRAS,
  ...STORAGE_EXTRAS,
  ...CONFIG_EXTRAS,
  ...ACCESS_EXTRAS,
  ...CLUSTER_EXTRAS,
};

export { useServiceAccountRoles } from "./access";
export { ListDataContext, RowClusterContext } from "./helpers";
