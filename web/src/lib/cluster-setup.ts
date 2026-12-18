// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { create } from "zustand";

/** Set when the server started without a usable kubeconfig. */
export interface ClusterSetupInfo {
  reason: string;
  kubeconfigPath: string;
  /** The contexts in that kubeconfig, when it has some but none KubeGlass could use. */
  contexts: string[];
  /** The kubeconfig's current-context, the one kubectl uses; "" when it names none. */
  currentContext?: string;
  /** Why each context that can't be used can't, by name ("the client certificate ~/.kube/work.crt doesn't exist"). */
  problems?: Record<string, string>;
  /** The kubeconfig is there but can't be read (not valid YAML): kubectl and the local cluster tools fail on it too. */
  unreadable?: boolean;
  /** The command that moves it aside ("mv ~/.kube/config ~/.kube/config.broken"), with unreadable. */
  moveAside?: string;
}

/** What GET /api/v1/demo-config answers. */
export interface DemoConfig {
  demoMode?: boolean;
  waitingForCluster?: boolean;
  reason?: string;
  kubeconfigPath?: string;
  contexts?: string[];
  currentContext?: string;
  problems?: Record<string, string>;
  unreadable?: boolean;
  moveAside?: string;
}

/** The setup screen's information from a setup-mode server's demo-config. */
export function setupInfoFrom(data: DemoConfig): ClusterSetupInfo {
  return {
    reason: data.reason ?? "",
    kubeconfigPath: data.kubeconfigPath ?? "~/.kube/config",
    contexts: data.contexts ?? [],
    currentContext: data.currentContext ?? "",
    problems: data.problems ?? {},
    unreadable: data.unreadable ?? false,
    moveAside: data.moveAside ?? "",
  };
}

interface ClusterSetupState {
  info: ClusterSetupInfo | null;
  /** The server said whether it runs in demo or setup mode (or didn't answer); until then the app checks nothing. */
  checked: boolean;
  /** The KubeGlass server has answered in this page load; failing after that is a lost connection, not a first run. */
  serverAnswered: boolean;
  /** The last cluster (context) that answered in this page load; its pages keep their data when it stops. */
  clusterAnswered?: string;
  /**
   * The cluster whose objects a page showed in this page load (usePageShowsData):
   * its pages aren't covered while the first check is still on its way.
   */
  dataShown?: string;
}

export const useClusterSetup = create<ClusterSetupState>(() => ({ info: null, checked: false, serverAnswered: false }));
