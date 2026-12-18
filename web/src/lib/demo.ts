// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { t } from "@/i18n";
import { activateDemoMode } from "@/lib/api";
import { useTerminalStore } from "@/stores/terminalStore";
// Pods of the demo cluster, labeled as the pod picker labels them.
const DEMO_TERMINAL_SESSIONS = [
  { label: "api-gateway-7b9f4c6d8-xq2lm", namespace: "production", pod: "api-gateway-7b9f4c6d8-xq2lm", type: "pod-exec" as const },
  { label: "notification-svc-8f7e6d5c4-kl012", namespace: "production", pod: "notification-svc-8f7e6d5c4-kl012", type: "pod-exec" as const },
  { label: "prometheus-server-0", namespace: "monitoring", pod: "prometheus-server-0", type: "pod-exec" as const },
  { get label() { return t("terminalPanel.localShell"); }, type: "local-shell" as const },
];

/**
 * Enters demo mode and seeds a terminal workspace with sample sessions, in
 * the dock left closed until someone opens it.
 */
export function launchDemoWorkspace(): void {
  activateDemoMode();

  const terminalState = useTerminalStore.getState();
  // The sample shells wait in the dock, as tabs, closed: the
  // Overview is what the sample data opens on, not four fake shells over it.
  // A workspace someone already has stays as they left it.
  if (terminalState.sessions.length > 0) return;
  const now = Date.now();
  DEMO_TERMINAL_SESSIONS.forEach((session, index) => {
    terminalState.addSession({
      id: `demo-exec-${now + index}`,
      ...session,
    });
  });
  terminalState.setLayout("tabs");
  // Set explicitly: addSession opens the panel as a side effect.
  terminalState.setPanelOpen(false);
}
