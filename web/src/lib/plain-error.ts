// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Why a request failed, in a sentence someone can act on, instead of
 * "API Error 503: Service Unavailable". The server's own words stay
 * available as the detail, for whoever wants them.
 */
import { t } from "@/i18n";
import { ApiError } from "@/lib/api";
import { authSession } from "@/lib/auth";
import { errorReason } from "@/lib/error-reason";

export interface PlainError {
  /** One sentence: what went wrong. */
  cause: string;
  /** The server's message and status, when they say more than the cause. */
  detail?: string;
  /** The request never reached KubeGlass, or the cluster didn't answer it: trying again later may work. */
  unreachable: boolean;
}

/**
 * The causes by HTTP status, for the statuses that have a plain meaning; a
 * 401's is refusedKey's, a 503's unavailableKey's.
 */
const BY_STATUS: Record<number, string> = {
  403: "plainError.forbidden",
  404: "plainError.notFound",
  408: "plainError.timeout",
  429: "plainError.busy",
  502: "plainError.clusterNoAnswer",
  504: "plainError.timeout",
};

const UNREACHABLE = new Set([0, 408, 502, 503, 504]);

/** The causes by the server's error code, where it says more than the status. */
const BY_CODE: Record<string, string> = {
  no_cluster: "plainError.noCluster",
  // A pasted token goes to its own cluster only (auth mode "token").
  token_other_cluster: "plainError.tokenOtherCluster",
  // Act As for an identity the user may not impersonate: every request is refused, not this one.
  act_as_forbidden: "plainError.actAsForbidden",
  context_not_found: "plainError.contextNotFound",
  // The kubeconfig's exec plugin failed: the request never reached the cluster.
  credentials_failed: "plainError.credentialsFailed",
  // The API server's own 503, which KubeGlass answers with a 502 (internal/api formatResourceError).
  api_unavailable: "plainError.unavailable",
  // KubeGlass's own 503s: no clients for the cluster yet, no metrics source,
  // and a request past its deadline (internal/server withAPITimeout).
  NO_CLIENT: "plainError.noClient",
  metrics_unavailable: "plainError.noMetrics",
  request_timeout: "plainError.serverTimeout",
};

/** Codes whose cause is something to set up: asking again later won't help. */
const SETUP = new Set(["metrics_unavailable"]);

/**
 * What a 503 means that names no cause BY_CODE knows. KubeGlass sends the
 * API server's as a 502, so one with an error code is KubeGlass's own, and
 * its message, when it sends one, is the cause (undefined); one without
 * came from a proxy or load balancer in front of KubeGlass.
 */
function unavailableKey(error: ApiError): string | undefined {
  if (!error.errorCode) return "plainError.proxyUnavailable";
  return error.serverMessage ? undefined : "plainError.kubeglassUnavailable";
}

/**
 * Whether the server refused the identity a request acts as, an Act As it
 * may not take or a pasted token for another cluster, rather than what the
 * request asked for: every request fails the same way, and RBAC on the
 * object or its namespace isn't the cause.
 */
export function refusedIdentity(error: unknown): boolean {
  return error instanceof ApiError && (error.errorCode === "act_as_forbidden" || error.errorCode === "token_other_cluster");
}

/**
 * What a 401 means here. A sign-in that ended goes to the sign-in page
 * (lib/auth: needsSignIn), and in token mode every 401 is one. Any other is
 * the cluster refusing the credentials KubeGlass used: in local mode the
 * kubeconfig's, which are the user's to renew; otherwise KubeGlass's own.
 */
function refusedKey(): string {
  const mode = authSession()?.mode ?? "local";
  if (mode === "token") return "plainError.signedOut";
  return mode === "local" ? "plainError.credentialsRefused" : "plainError.serverCredentialsRefused";
}

export function plainError(error: unknown): PlainError {
  if (error instanceof ApiError) {
    const key = BY_CODE[error.errorCode] ?? (error.status === 401 ? refusedKey() : error.status === 503 ? unavailableKey(error) : BY_STATUS[error.status]);
    const raw = error.serverMessage || "";
    const status = `HTTP ${error.status}${error.statusText ? ` ${error.statusText}` : ""}`;
    // The API server's own words, which say more than KubeGlass's, when it sent them.
    const words = errorReason(error, raw) ?? raw;
    if (key) return { cause: t(key), detail: words ? `${words} (${status})` : status, unreachable: UNREACHABLE.has(error.status) && !SETUP.has(error.errorCode) };
    // A 500 and the like, or KubeGlass's 503 that says why: the server's message is the cause, if it sent one.
    const reason = errorReason(error, raw);
    return { cause: raw ? t("plainError.serverSaid", { message: raw }) : t("plainError.failedStatus", { status: error.status }), detail: reason ? `${reason} (${status})` : status, unreachable: false };
  }
  if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return { cause: t("plainError.timeout"), unreachable: true };
  }
  // fetch rejects with a TypeError when there is no answer at all.
  if (error instanceof TypeError) return { cause: t("plainError.noServer"), detail: error.message, unreachable: true };
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return { cause: message || t("plainError.unknown"), unreachable: false };
}

/**
 * A failed request in the words to show next to what failed: the server's
 * message, and Kubernetes' own reason when it gave one.
 */
export function failedRequest(error: unknown): { message: string; reason?: string } {
  const message = (error instanceof ApiError && error.serverMessage) || (error instanceof Error ? error.message : String(error));
  return { message, reason: errorReason(error, message) };
}
