// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a shell tab shows when its shell couldn't open: the cluster refused
 * the exec, KubeGlass couldn't reach the cluster or get credentials for it
 * (the server's typed refusal), or the sign-in ended. It says why in plain
 * words, with what the cluster said, and offers the next steps that help
 * (refusalView). A debug container that exited never starts again, so the
 * tab offers another for the container it debugged, where the user may add
 * one (pod:debug), as NoShell does. All of it on the tab's cluster.
 */
import { useQuery } from "@tanstack/react-query";
import { Bug, CalendarClock, CirclePause, Container, KeyRound, List, Loader2, LogIn, type LucideIcon, RotateCw, ScrollText, SearchX, ShieldX, Unplug } from "lucide-react";
import { useNavigate } from "react-router";

import { PermissionGate } from "@/components/PermissionGate";
import { Button } from "@/components/ui";
import { t } from "@/i18n";
import { listHref, objectHref } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { apiClient, P } from "@/lib/api";
import { redirectToSignIn } from "@/lib/auth";
import { withCluster } from "@/lib/list-clusters";
import { type ExecRefusal, type RefusalStep, refusalView } from "@/lib/terminal/exec-close";
import { useAppStore } from "@/stores/appStore";
import { useTerminalStore } from "@/stores/terminalStore";

import { ShellPanel } from "./ShellPanel";
import { useDebugger } from "./useDebugger";

const ICONS: Record<ExecRefusal["code"], LucideIcon> = {
  sign_in_required: KeyRound,
  signed_out: KeyRound,
  pod_not_found: SearchX,
  container_not_found: SearchX,
  container_not_running: CirclePause,
  forbidden: ShieldX,
  unauthorized: KeyRound,
  credentials_failed: KeyRound,
  api_unreachable: Unplug,
  node_unreachable: Unplug,
  exec_refused: ShieldX,
};

export interface ShellRefusedProps {
  refusal: ExecRefusal;
  namespace: string;
  pod: string;
  /** The tab's container. */
  container?: string;
  /** The tab's cluster when it isn't the one the app shows. */
  cluster?: string;
  /**
   * Open the tab again: as it was ({}), in the pod's default container
   * (container null), or in another container (a new debug container).
   */
  onRetry: (change: { container?: string | null }) => void;
}

interface PodLike {
  status?: {
    phase?: string;
    containerStatuses?: { name: string; state?: { waiting?: unknown }; lastState?: { terminated?: unknown } }[];
  };
}

/**
 * Whether the container has never run, so it has no logs to read: the pod
 * is Pending, or the container waits (being created, pulling its image)
 * without having run before. Undefined until the pod has been read.
 */
function useNeverStarted(enabled: boolean, namespace: string, pod: string, container: string | undefined, cluster?: string): boolean | undefined {
  const { data } = useQuery({
    queryKey: ["shell-refused-pod", cluster ?? "", namespace, pod],
    queryFn: async ({ signal }) => (await apiClient.get<{ data?: PodLike }>(`/api/v1/namespaces/${P(namespace)}/pods/${P(pod)}`, { signal, cluster }))?.data ?? null,
    enabled,
    staleTime: 10_000,
    retry: false,
  });
  if (!data) return undefined;
  if (data.status?.phase === "Pending") return true;
  const cs = data.status?.containerStatuses?.find((c) => c.name === container);
  return !!cs?.state?.waiting && !cs.lastState?.terminated;
}

export function ShellRefused({ refusal, namespace, pod, container, cluster, onRetry }: ShellRefusedProps) {
  const navigate = useNavigate();
  // Act As is the session's cluster's: on another cluster the shell runs as the user.
  const impersonating = useAppStore((s) => s.impersonation?.user) || undefined;
  const actingAs = cluster ? undefined : impersonating;
  const { busy, problem, start } = useDebugger<"debug">(namespace, pod, cluster);
  const neverStarted = useNeverStarted(refusal.code === "container_not_running" && !refusal.target, namespace, pod, refusal.container || container, cluster);
  const view = refusalView(refusal, { namespace, pod, container, actingAs, neverStarted });
  const refusedContainer = refusal.container || container;

  const step = (s: RefusalStep, main: boolean) => {
    const variant = main ? "primary" : "default";
    switch (s) {
      case "signIn":
        return (
          <Button key={s} size="sm" variant={variant} iconLeft={<LogIn className="size-3.5" />} onClick={() => redirectToSignIn("expired")}>
            {t("shellRefused.signIn")}
          </Button>
        );
      case "tryAgain":
        return (
          <Button key={s} size="sm" variant={variant} iconLeft={<RotateCw className="size-3.5" />} onClick={() => onRetry({})}>
            {t("shellRefused.tryAgain")}
          </Button>
        );
      case "defaultContainer":
        return (
          <Button key={s} size="sm" variant={variant} iconLeft={<Container className="size-3.5" />} onClick={() => onRetry({ container: null })}>
            {t("shellRefused.defaultContainer")}
          </Button>
        );
      case "logs":
        return (
          <Button key={s} size="sm" variant={variant} iconLeft={<ScrollText className="size-3.5" />} onClick={() => useTerminalStore.getState().requestPodLogs(namespace, pod, refusedContainer, { cluster })}>
            {t("shellRefused.logs")}
          </Button>
        );
      case "events": {
        const pods = currentRegistry().resolve("pods");
        return pods ? (
          <Button key={s} size="sm" variant={variant} iconLeft={<CalendarClock className="size-3.5" />} onClick={() => void navigate(withCluster(objectHref(pods, namespace, pod, { tab: "events" }), cluster))}>
            {t("shellRefused.events")}
          </Button>
        ) : null;
      }
      case "newDebugger":
        return (
          <PermissionGate key={s} action="pod:debug" namespace={namespace} name={pod} cluster={cluster}>
            <Button
              size="sm"
              variant={variant}
              disabled={!refusal.target || !!busy}
              iconLeft={busy ? <Loader2 className="size-3.5 animate-spin" /> : <Bug className="size-3.5" />}
              onClick={() => void start("debug", refusal.target, (name) => onRetry({ container: name }))}
            >
              {busy ? t("noShell.startingDebug") : t("shellRefused.newDebugger")}
            </Button>
          </PermissionGate>
        );
      case "pods":
        return (
          <Button key={s} size="sm" variant={variant} iconLeft={<List className="size-3.5" />} onClick={() => void navigate(withCluster(listHref("pods", { ns: namespace }), cluster))}>
            {t("shellRefused.pods", { namespace })}
          </Button>
        );
    }
  };

  return (
    <ShellPanel icon={ICONS[refusal.code]} title={view.title} body={view.body}>
      {view.detail && <p className="break-words font-mono text-xs leading-relaxed text-content-tertiary">{view.detail}</p>}
      <div className="flex flex-wrap justify-center gap-2">{view.steps.map((s, i) => step(s, i === 0))}</div>
      {problem && (
        <div role="alert" className="space-y-1">
          <p className="text-xs text-status-error">{t("noShell.debugFailed", { reason: problem.reason })}</p>
          {problem.hint && <p className="text-xs text-content-secondary">{problem.hint}</p>}
        </div>
      )}
    </ShellPanel>
  );
}
