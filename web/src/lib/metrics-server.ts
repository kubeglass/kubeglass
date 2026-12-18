// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { onContext } from "@/lib/kubectl";

/** The command that installs metrics-server, from its latest release. */
export const METRICS_SERVER_INSTALL = "kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml";
export const METRICS_SERVER_DOCS = "https://github.com/kubernetes-sigs/metrics-server#installation";

/**
 * The install command for the cluster KubeGlass shows, which needn't be
 * kubectl's current context: without --context it would install
 * metrics-server on whatever cluster kubectl is on.
 */
export function metricsServerInstall(context?: string): string {
  return onContext(METRICS_SERVER_INSTALL, context || undefined);
}
