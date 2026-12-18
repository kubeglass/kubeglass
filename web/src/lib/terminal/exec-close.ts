// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What the server's messages and close codes on an exec socket mean for
 * the tab (internal/ws/terminal.go): its cluster left the kubeconfig, the
 * sign-in ended, the image has no shell, the cluster refused the exec (and
 * why), the exec failed, the shell ended, or the connection dropped and the
 * tab tries again. Only a drop is worth trying again by itself.
 */
import { hasMessage, t } from "@/i18n";
import { authSession } from "@/lib/auth";
import { localShellOffReason } from "@/lib/localShell";
import { formatDuration } from "@/lib/utils";
import type { WsRefusal } from "@/lib/ws-url";

/** The close code of an exec socket whose container has no shell (internal/ws CloseNoShell). */
export const CLOSE_NO_SHELL = 4412;
/**
 * The close code of a socket refused because the cluster it names isn't in
 * the kubeconfig any more (internal/api refuseClients, 4000 and 404).
 */
export const CLOSE_CLUSTER_GONE = 4404;
/** The exec failed, and the error before the close said why. */
export const CLOSE_EXEC_FAILED = 1011;
/**
 * The close code of a socket opened without a sign-in, such as after the
 * session ended, in the modes where KubeGlass signs people in
 * (internal/middleware WSCloseSignInRequired).
 */
export const CLOSE_SIGN_IN_REQUIRED = 4401;

/** The server's typed error for an image without a shell. */
export interface NoShellPayload {
  code: "no_shell";
  /** The shell asked for; "" when any was looked for. */
  shell?: string;
  container?: string;
}

export function isNoShell(payload: unknown): payload is NoShellPayload {
  return !!payload && typeof payload === "object" && (payload as { code?: unknown }).code === "no_shell";
}

/** The codes of an exec the cluster refused, or that never reached it (internal/ws ExecRefusedError). */
const REFUSAL_CODES = [
  "pod_not_found",
  "container_not_found",
  "container_not_running",
  "forbidden",
  "unauthorized",
  "credentials_failed",
  "api_unreachable",
  "node_unreachable",
  "exec_refused",
] as const;

/**
 * The server's typed error for a shell that never started: the cluster
 * refused the exec, or KubeGlass couldn't reach it or get credentials for
 * it. "sign_in_required" and "signed_out" are the tab's own, for a socket
 * closed with CLOSE_SIGN_IN_REQUIRED, the second when the person signed
 * out (in another tab) while the shell was open.
 */
export interface ExecRefusal {
  code: (typeof REFUSAL_CODES)[number] | "sign_in_required" | "signed_out";
  /** Why, in English, for a page that doesn't know the code. */
  message?: string;
  /** What the API server, the kubelet or the credential plugin said. */
  detail?: string;
  container?: string;
  /** The permission RBAC refused (forbidden): "create" on "pods/exec". */
  verb?: string;
  resource?: string;
  /** For a debug container that isn't running, the container it debugs. */
  target?: string;
}

export function isExecRefusal(payload: unknown): payload is ExecRefusal {
  const code = !!payload && typeof payload === "object" ? (payload as { code?: unknown }).code : undefined;
  return (REFUSAL_CODES as readonly unknown[]).includes(code);
}

/**
 * A warning (terminal_idle_warning) or error a shell's socket sends with a
 * code the tab words itself (internal/ws terminalNotice). message is the
 * server's English, for a code the tab doesn't know.
 */
export interface TerminalNotice {
  code: string;
  message?: string;
  /** How long until the session closes, in a warning. */
  seconds?: number;
  /** The limit it closes at: how long a session may be idle, or last. */
  limitSeconds?: number;
  /** What the cluster or the exec stream said. */
  detail?: string;
}

/** A notice in the tab's words, with what the cluster said as its hint; undefined for one without a known code. */
export function noticeText(payload: unknown): { text: string; hint?: string } | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const n = payload as TerminalNotice;
  const time = formatDuration(n.seconds ?? 0);
  const limit = formatDuration(n.limitSeconds ?? 0);
  switch (n.code) {
    case "idle_close":
      return { text: t("terminal.msg.idleClose", { time }) };
    case "lifetime_close":
      return { text: t("terminal.msg.lifetimeClose", { time, limit }) };
    case "idle_closed":
      return { text: t("terminal.msg.idleClosed", { limit }) };
    case "lifetime_ended":
      return { text: t("terminal.msg.lifetimeEnded", { limit }) };
    case "credentials_refused":
      return { text: t("terminal.msg.credentialsRefused") };
    case "exec_revoked":
      return { text: t("terminal.msg.execRevoked") };
    case "exec_failed":
      return { text: t("terminal.msg.execFailed"), hint: n.detail || undefined };
    case "exec_stream_failed":
      return { text: t("terminal.msg.streamFailed"), hint: n.detail || undefined };
    default:
      return undefined;
  }
}

/** The typed error the server sent before closing an exec socket: no shell, or a refused exec. */
export type SeenError = "noShell" | "refused" | null;

/**
 * How an exec socket closed, for a tab that has already handled refusals
 * (read-only, another cluster). seen is the typed error the socket sent
 * before it closed. A sign-in refusal whose reason is "cookie_conflict"
 * isn't an ended session: the browser sent two session cookies, and
 * signing in again wouldn't help.
 */
export function closeOutcome(code: number, opened: boolean, seen: SeenError, reason = ""): "clusterGone" | "signIn" | "signedOut" | "cookieConflict" | "refused" | "noShell" | "failed" | "ended" | "retry" {
  if (code === CLOSE_CLUSTER_GONE) return "clusterGone";
  if (code === CLOSE_SIGN_IN_REQUIRED) return reason === "cookie_conflict" ? "cookieConflict" : reason === "signed_out" ? "signedOut" : "signIn";
  if (seen === "refused") return "refused";
  if (code === CLOSE_NO_SHELL || seen === "noShell") return "noShell";
  if (code === CLOSE_EXEC_FAILED) return "failed";
  if (opened && (code === 1000 || code === 1001)) return "ended";
  return "retry";
}

/**
 * Whether a refused shell on this computer was refused for being off (not
 * asked for, or kept off by the server): a restart of KubeGlass changes
 * that, so the tab offers to reconnect. A refusal of the request itself
 * (a proxy, another host) stays one.
 */
export function localShellIsOff(refusal: WsRefusal | null): boolean {
  return refusal?.kind === "localShell" && (refusal.why === "off" || localShellOffReason(refusal.why) !== undefined);
}

/**
 * What a shell says when the server refused it with 4403 (or a reason that
 * says forbidden): the cause when it is Act As for an identity the user may
 * not impersonate, or a pasted token for another cluster (the reason's
 * error code, which wsRefusal reads), else the pods/exec permission.
 */
export function forbiddenMessage(refusal: WsRefusal | null, actingAs: string): { text: string; hint: string } {
  if (refusal?.kind === "actAs") return { text: t("terminal.msg.actAsForbidden", { user: actingAs }), hint: t("terminal.msg.actAsForbiddenHint") };
  if (refusal?.kind === "tokenOtherCluster") return { text: t("plainError.tokenOtherCluster"), hint: t("fleet.reason.tokenOtherNext") };
  if (refusal?.kind === "nodeShell") return { text: t("terminal.msg.nodeShellForbidden"), hint: t("terminal.msg.nodeShellForbiddenHint") };
  if (refusal?.kind === "nodeShellUnread") return { text: t("terminal.msg.nodeShellUnread"), hint: t("terminal.msg.nodeShellUnreadHint") };
  if (refusal?.kind === "localShell") {
    // Off: not asked for (Settings' "how to turn it on"), or kept off by the server (Settings' reason).
    if (refusal.why === "off") return { text: t("terminal.msg.localShellIsOff"), hint: t("settings.localShellOff") };
    const why = localShellOffReason(refusal.why);
    if (why) return { text: t("terminal.msg.localShellIsOff"), hint: why };
    const key = `terminal.msg.localShellRefusedWhy.${refusal.why}`;
    return { text: t("terminal.msg.localShellRefused"), hint: t(hasMessage(key) ? key : "terminal.msg.localShellRefusedWhy.other") };
  }
  return { text: t("terminal.msg.accessDenied"), hint: t("terminal.msg.noExecAskAdmin") };
}

/** A next step a refused shell offers; a view's first is its main button. */
export type RefusalStep = "signIn" | "tryAgain" | "defaultContainer" | "logs" | "events" | "newDebugger" | "pods";

/** What a shell tab says about an ExecRefusal. */
export interface RefusalView {
  title: string;
  /** What it means and what to do. */
  body: string;
  /** What the cluster, the connection or the credential plugin said, when the body doesn't give it. */
  detail?: string;
  steps: RefusalStep[];
}

/**
 * What a refused shell says in plain words, and the next steps that can
 * help. Signing in again is offered only where KubeGlass signs people in
 * and the sign-in is what failed: a session that ended (oidc and token
 * modes), or a pasted token the cluster no longer accepts (token mode).
 * Elsewhere a 401 is the cluster refusing the kubeconfig's credentials
 * (local mode) or KubeGlass's own, in plainError's words. mode is the
 * server's auth mode.
 */
export function refusalView(
  refusal: ExecRefusal,
  where: {
    namespace: string; pod: string; container?: string; actingAs?: string;
    /** The container has never run (the pod is pending, or it is still being created): it has no logs, its events say why. */
    neverStarted?: boolean;
  },
  mode: string = authSession()?.mode ?? "local",
): RefusalView {
  const { namespace, pod } = where;
  const container = refusal.container || where.container || pod;
  const detail = refusal.detail || undefined;
  switch (refusal.code) {
    case "sign_in_required":
      return { title: t("shellRefused.signInNeeded"), body: t("shellRefused.signInNeededBody"), steps: ["signIn"] };
    case "signed_out":
      return { title: t("shellRefused.signedOut"), body: t("shellRefused.signedOutBody"), steps: ["signIn"] };
    case "pod_not_found":
      return { title: t("shellRefused.podGone", { pod }), body: t("shellRefused.podGoneBody", { namespace }), detail, steps: ["pods", "tryAgain"] };
    case "container_not_found":
      return { title: t("shellRefused.noContainer", { pod, container }), body: t("shellRefused.noContainerBody"), detail, steps: ["defaultContainer"] };
    case "container_not_running":
      // An ephemeral container never starts again.
      if (refusal.target) {
        return { title: t("shellRefused.debuggerExited", { container }), body: t("shellRefused.debuggerExitedBody", { container, target: refusal.target }), detail, steps: ["newDebugger", "logs"] };
      }
      if (where.neverStarted) {
        return { title: t("shellRefused.notStarted", { container }), body: t("shellRefused.notStartedBody"), detail, steps: ["events", "tryAgain"] };
      }
      return { title: t("shellRefused.notRunning", { container }), body: t("shellRefused.notRunningBody"), detail, steps: ["logs", "tryAgain"] };
    case "forbidden": {
      const { verb, resource } = refusal;
      const body = !verb || !resource
        ? t("terminal.msg.noExecAskAdmin")
        : where.actingAs
          ? t("shellRefused.forbiddenActAsBody", { user: where.actingAs, verb, resource, namespace })
          : t("shellRefused.forbiddenBody", { verb, resource, namespace });
      return { title: t("shellRefused.forbidden", { pod }), body, detail, steps: ["tryAgain"] };
    }
    case "unauthorized": {
      // The API server's "Unauthorized" says nothing the title doesn't.
      const said = detail?.toLowerCase() === "unauthorized" ? undefined : detail;
      if (mode === "token") return { title: t("shellRefused.tokenRefused"), body: t("shellRefused.tokenRefusedBody"), detail: said, steps: ["signIn"] };
      const body = mode === "local" ? t("plainError.credentialsRefused") : t("plainError.serverCredentialsRefused");
      return { title: t("shellRefused.credentialsRefused"), body, detail: said, steps: ["tryAgain"] };
    }
    case "credentials_failed":
      return { title: t("shellRefused.credentialsFailed"), body: t("plainError.credentialsFailed"), detail, steps: ["tryAgain"] };
    case "api_unreachable":
      return { title: t("shellRefused.noAnswer"), body: t("shellRefused.noAnswerBody"), detail, steps: ["tryAgain"] };
    case "node_unreachable":
      return { title: t("shellRefused.nodeNoAnswer"), body: t("shellRefused.nodeNoAnswerBody"), detail, steps: ["tryAgain"] };
    case "exec_refused":
      // An admission policy, say: its words are the reason.
      return { title: t("shellRefused.refused"), body: t("plainError.serverSaid", { message: detail ?? refusal.message ?? "" }), steps: ["tryAgain"] };
  }
}
