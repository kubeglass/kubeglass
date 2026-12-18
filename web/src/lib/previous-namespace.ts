// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useAppStore } from "@/stores/appStore";
import { useFleetStore } from "@/stores/fleetStore";

/**
 * Keeps, for each cluster, the namespace it was on before the one it is on
 * now, for ":ns -" as kubens - goes back: every change of namespace on the
 * same cluster, whoever makes it (the picker, #, :ns, a link's ?ns=). A
 * switch of cluster changes the namespace too, to the one that cluster
 * opens in, and isn't one; nor is the kubeconfig's namespace the cluster
 * opens in when its list arrives after the cluster did ("all" until then).
 * Returns the function that stops it.
 */
export function trackPreviousNamespace(): () => void {
  return useAppStore.subscribe((state, before) => {
    const context = state.currentContext;
    if (!context || context !== before.currentContext || state.currentNamespace === before.currentNamespace) return;
    if (state.kubeconfigNamespaces !== before.kubeconfigNamespaces) return;
    useFleetStore.getState().setPreviousNamespace(context, before.currentNamespace);
  });
}
