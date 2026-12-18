// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useCanI } from "@/hooks/security/useCanI";

import { useResourceWatch } from "./useResourceWatch";

/** Whether the app-wide watches can run: list in every namespace. */
const ALL_PODS = { verb: "list", resource: "pods" } as const;
const ALL_DEPLOYMENTS = { verb: "list", group: "apps", resource: "deployments" } as const;

/**
 * The watches of every pod and Deployment that stay open across pages, so
 * the lists, the namespaces' views and the open object's page get changes
 * as they happen. Only for a user who may list them in every namespace:
 * for one who may read only some, the server can't make the List, and the
 * pages poll their own namespaces instead.
 */
export function useAppWideWatches(enabled: boolean): void {
  const allPods = useCanI(enabled ? ALL_PODS : null);
  const allDeployments = useCanI(enabled ? ALL_DEPLOYMENTS : null);
  useResourceWatch({
    resource: "pods",
    namespace: "",
    queryKey: ["pods", ""],
    enabled: enabled && allPods === true,
  });
  useResourceWatch({
    resource: "deployments",
    namespace: "",
    queryKey: ["deployments", ""],
    group: "apps",
    enabled: enabled && allDeployments === true,
  });
}
