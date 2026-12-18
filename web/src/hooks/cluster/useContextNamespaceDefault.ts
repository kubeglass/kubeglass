// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useEffect } from "react";

import { useContexts, useNamespaces } from "@/hooks/kube-query/resource-hooks";
import { ApiError } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";

/**
 * Starts users in their kubeconfig namespace when they can't list
 * namespaces. People with access to only a few namespaces usually have one
 * set in their context, as kubectl uses it; on "All namespaces" every list
 * they open would be forbidden. The namespace is added to the allowed
 * namespaces for the context, which Settings can change.
 */
export function useContextNamespaceDefault() {
  const context = useAppStore((s) => s.currentContext);
  const hasAllowed = useAppStore((s) => (s.allowedNamespacesByContext[s.currentContext]?.length ?? 0) > 0);
  const { data: contexts } = useContexts();
  const kubeconfigNamespace = contexts?.find((c) => c.name === context)?.namespace;
  const { error } = useNamespaces({ enabled: !!kubeconfigNamespace && !hasAllowed });
  const forbidden = error instanceof ApiError && error.status === 403;

  useEffect(() => {
    if (!forbidden || !kubeconfigNamespace || hasAllowed || !context) return;
    const store = useAppStore.getState();
    store.setAllowedNamespaces(context, [kubeconfigNamespace]);
    if (store.currentNamespace === "all") store.setCurrentNamespace(kubeconfigNamespace);
  }, [forbidden, kubeconfigNamespace, hasAllowed, context]);
}
