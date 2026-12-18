// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a shell tab shows when the container's image has no shell (the
 * server's "no_shell"): what that means, and what can be done instead. A
 * debug container brings busybox into the pod, sharing the container's
 * processes, and opens its shell here; Files browses the container's files
 * through it; Logs opens the container's logs in the dock. When a shell
 * that was asked for isn't there, it offers the one the image has. All of
 * it on the tab's cluster: Files opens the pod's page there, as a list's row
 * of another cluster does. Debug container and Files add a debug container
 * when none runs, so they are offered as the pod page's Debug is: where the
 * user may patch pods/ephemeralcontainers (pod:debug).
 */
import { Bug, FolderOpen, Loader2, ScrollText, TerminalSquare } from "lucide-react";
import { useEffect } from "react";
import { useNavigate } from "react-router";

import { PermissionGate } from "@/components/PermissionGate";
import { Button } from "@/components/ui";
import { t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { withCluster } from "@/lib/list-clusters";
import { TARGET_ROOT } from "@/lib/terminal/debug-container";
import { markNoShell } from "@/lib/terminal/no-shell";
import { useAppStore } from "@/stores/appStore";
import { useTerminalStore } from "@/stores/terminalStore";

import { KeepFlags } from "./KeepFlags";
import { ShellPanel } from "./ShellPanel";
import { useDebugger } from "./useDebugger";

export interface NoShellProps {
  namespace: string;
  pod: string;
  container?: string;
  /** The shell that was asked for; "" when any was looked for. */
  shell: string;
  /** Open the tab again: in another container (a debug container), or with the shell the image has. */
  onRetry: (change: { container?: string; anyShell?: boolean }) => void;
  /** The tab's cluster when it isn't the one the app shows. */
  cluster?: string;
}

export function NoShell({ namespace, pod, container, shell, onRetry, cluster }: NoShellProps) {
  const navigate = useNavigate();
  const { busy, problem, start } = useDebugger<"debug" | "files">(namespace, pod, cluster);
  // Remembered, so the pod's Shell and Files go to its running debug container next time.
  const current = useAppStore((s) => s.currentContext);
  const onCluster = cluster || current;
  useEffect(() => {
    if (!shell && container) markNoShell(onCluster, namespace, pod, container);
  }, [shell, container, onCluster, namespace, pod]);

  const openFiles = (debuggerName: string, reads?: boolean) => {
    const page = hrefFor({ apiVersion: "v1", kind: "Pod", namespace, name: pod }, { tab: "shell", view: "files" });
    // One that can't read the target's files opens at its own root.
    const params = new URLSearchParams({ container: debuggerName, ...(reads !== false && { path: TARGET_ROOT }) });
    if (page) void navigate(withCluster(`${page}&${params.toString()}`, cluster));
  };

  if (shell) {
    return (
      <ShellPanel title={t("noShell.missingShell", { shell })} body={t("noShell.missingShellBody", { container: container ?? pod })}>
        <Button size="sm" variant="primary" iconLeft={<TerminalSquare className="size-3.5" />} onClick={() => onRetry({ anyShell: true })}>
          {t("noShell.useAnyShell")}
        </Button>
      </ShellPanel>
    );
  }
  return (
    <ShellPanel title={t("noShell.title")} body={t("noShell.body", { container: container ?? pod })}>
      <div className="flex flex-wrap justify-center gap-2">
        <PermissionGate action="pod:debug" namespace={namespace} name={pod} cluster={cluster}>
          <Button
            size="sm"
            variant="primary"
            disabled={!container || !!busy}
            iconLeft={busy === "debug" ? <Loader2 className="size-3.5 animate-spin" /> : <Bug className="size-3.5" />}
            onClick={() => void start("debug", container, (name) => onRetry({ container: name }))}
          >
            {busy === "debug" ? t("noShell.startingDebug") : t("noShell.debug")}
          </Button>
        </PermissionGate>
        <PermissionGate action="pod:debug" namespace={namespace} name={pod} cluster={cluster}>
          <Button
            size="sm"
            disabled={!container || !!busy}
            iconLeft={busy === "files" ? <Loader2 className="size-3.5 animate-spin" /> : <FolderOpen className="size-3.5" />}
            onClick={() => void start("files", container, openFiles)}
          >
            {t("noShell.files")}
          </Button>
        </PermissionGate>
        <Button size="sm" iconLeft={<ScrollText className="size-3.5" />} onClick={() => useTerminalStore.getState().requestPodLogs(namespace, pod, container, { cluster })}>
          {t("noShell.logs")}
        </Button>
      </div>
      <p className="text-xs leading-relaxed text-content-tertiary"><KeepFlags text={t("noShell.debugHint", { root: TARGET_ROOT })} /></p>
      {problem && (
        <div role="alert" className="space-y-1">
          <p className="text-xs text-status-error">{t("noShell.debugFailed", { reason: problem.reason })}</p>
          {problem.hint && <p className="text-xs text-content-secondary">{problem.hint}</p>}
        </div>
      )}
    </ShellPanel>
  );
}
