// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * WebSocket URLs. Browsers can't set headers on a WebSocket, so what an
 * HTTP request sends as headers goes in the query: the tab's session
 * (sid), the cluster the tab shows (ctx), the read-only mark (ro) and
 * "Act As" (as, asGroup). The server refuses a socket whose ctx isn't its
 * session's cluster, and a shell on a read-only cluster, by closing it
 * with one of the codes below (internal/ws/guard.go,
 * internal/middleware/readonly.go).
 */
import { addActAsParams, apiClient } from "@/lib/api";
import { redirectToSignIn, reportSignInProblem, signedOutElsewhere } from "@/lib/auth";
import { withBase } from "@/lib/base-path";
import { marksFor, tabContext } from "@/lib/cluster-marks";
import { followSessionContext, getSessionId, SESSION_CONTEXT_EVENT } from "@/lib/sessionInterceptor";
import { useAppStore } from "@/stores/appStore";

/** The tab's session is on another cluster than the one the URL named. */
export const WS_CLOSE_CONTEXT_MISMATCH = 4409;
/** A shell on a cluster that is read-only, or with KubeGlass in read-only mode. */
export const WS_CLOSE_READ_ONLY = 4423;
/**
 * Refused with HTTP 403's meaning before the socket did anything: Act As
 * for an identity the user may not impersonate, or a pasted token for
 * another cluster. The reason starts with the server's error code
 * (internal/api refuseClients).
 */
export const WS_CLOSE_FORBIDDEN = 4403;
/**
 * A socket opened without a sign-in (internal/middleware
 * WSCloseSignInRequired). With the reason "cookie_conflict" the browser sent
 * more than one session cookie, which signing in again doesn't fix. A
 * socket whose sign-in ended while it was open closes with it too: the
 * reason is "signed_out" when the person signed out (in another tab: this
 * one would be on its way to the server), "session_ended" otherwise.
 */
export const WS_CLOSE_SIGN_IN_REQUIRED = 4401;
export const WS_REASON_SIGNED_OUT = "signed_out";
/**
 * A watch or log stream whose cluster's kubeconfig entry changed, so the
 * server built its clients again (internal/ws CloseKubeconfigChanged): it
 * opens again on them at once; nothing is down.
 */
export const WS_CLOSE_KUBECONFIG_CHANGED = 1012;
export const WS_REASON_SESSION_ENDED = "session_ended";

export { SESSION_CONTEXT_EVENT };

export interface WsUrlOptions {
  /** The cluster the socket is for when it isn't the one the tab shows, such as a shell opened on another cluster. */
  cluster?: string;
}

/** The URL of a KubeGlass WebSocket at path ("/ws/watch", under the base path), for this tab. */
export function wsUrl(path: string, params?: URLSearchParams, opts: WsUrlOptions = {}): string {
  const { currentContext, clusterMarks } = useAppStore.getState();
  const q = new URLSearchParams(params);
  q.set("sid", getSessionId());
  // Until the server has said which cluster the tab is on, its session decides.
  const shown = tabContext();
  if (shown) q.set("ctx", shown);
  const target = opts.cluster || currentContext;
  if (opts.cluster && opts.cluster !== currentContext) q.set("cluster", opts.cluster);
  if (target && marksFor(target, clusterMarks?.[target]).readOnly) q.set("ro", "1");
  addActAsParams(q);
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${withBase(path)}?${q.toString()}`;
}

/**
 * What the reason of a refused shell on this computer starts with, before why: off, or the reason the server kept
 * it off (exposed, read_only, auth_mode, in_cluster, windows), or what the request was refused for (listen, peer,
 * proxy, host, origin). See internal/ws LocalShellRefusedReason.
 */
const LOCAL_SHELL_REFUSED_PREFIX = "local_shell_refused: ";

/** What the reason of a socket refused for another cluster starts with, before the session's cluster (internal/ws: contextMismatchReason). */
const CONTEXT_MISMATCH_PREFIX = "context_mismatch: ";

/** Why the server refused a socket, from its close event. */
export type WsRefusal =
  | { kind: "context"; cluster: string }
  | { kind: "readOnly"; message: string }
  | { kind: "actAs" }
  | { kind: "tokenOtherCluster" }
  | { kind: "cookieConflict" }
  | { kind: "signedOut" }
  | { kind: "sessionEnded" }
  | { kind: "nodeShell" }
  | { kind: "nodeShellUnread" }
  | { kind: "localShell"; why: string };

/**
 * What a close event says about a refused socket, or null for any other
 * close. A socket refused for naming another cluster than the session's
 * also tells the app (SESSION_CONTEXT_EVENT), which then shows that one;
 * one refused for two session cookies raises the cookie_conflict problem,
 * as an API answer does (lib/auth), so the advice shows. One closed because
 * its sign-in ended sends the tab to the sign-in page, which says why.
 */
export function wsRefusal(event: Pick<CloseEvent, "code" | "reason"> | undefined): WsRefusal | null {
  if (event?.code === WS_CLOSE_SIGN_IN_REQUIRED && event.reason === "cookie_conflict") {
    reportSignInProblem("cookie_conflict");
    return { kind: "cookieConflict" };
  }
  if (event?.code === WS_CLOSE_SIGN_IN_REQUIRED && event.reason === WS_REASON_SIGNED_OUT) {
    signedOutElsewhere();
    return { kind: "signedOut" };
  }
  if (event?.code === WS_CLOSE_SIGN_IN_REQUIRED && event.reason === WS_REASON_SESSION_ENDED) {
    redirectToSignIn("expired");
    return { kind: "sessionEnded" };
  }
  if (event?.code === WS_CLOSE_READ_ONLY) return { kind: "readOnly", message: event.reason };
  if (event?.code === WS_CLOSE_FORBIDDEN) {
    if (event.reason.startsWith("act_as_forbidden:")) return { kind: "actAs" };
    if (event.reason.startsWith("token_other_cluster:")) return { kind: "tokenOtherCluster" };
    // A terminal on a node shell pod, without the permission a node shell takes (internal/ws).
    if (event.reason.startsWith("node_shell_forbidden:")) return { kind: "nodeShell" };
    // A node shell pod the user may not read, so its node isn't known.
    if (event.reason.startsWith("node_shell_unread:")) return { kind: "nodeShellUnread" };
    // The shell on this computer, from a request that may not have come from this computer (internal/ws LocalShellRefusedReason).
    if (event.reason.startsWith(LOCAL_SHELL_REFUSED_PREFIX)) return { kind: "localShell", why: event.reason.slice(LOCAL_SHELL_REFUSED_PREFIX.length) };
    return null;
  }
  if (event?.code !== WS_CLOSE_CONTEXT_MISMATCH) return null;
  // "context_mismatch: " and the session's cluster, whose name may start
  // with a space; or the code alone when the name is too long for a close
  // frame, and then an API request, whose 409 names it, tells the app.
  const cluster = event.reason.startsWith(CONTEXT_MISMATCH_PREFIX) ? event.reason.slice(CONTEXT_MISMATCH_PREFIX.length) : "";
  if (cluster) followSessionContext(cluster);
  else void apiClient.get("/api/v1/cluster/reach").catch(() => undefined);
  return { kind: "context", cluster };
}
