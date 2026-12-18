// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Injects the per-session ID into every outgoing API request so the backend
 * can associate the request with the correct cluster context.
 *
 * The session ID is a UUID v4 generated once per browser tab, persisted in
 * sessionStorage so it survives page refreshes but is isolated per tab
 * (preventing session fixation), and sent as an `X-Session-ID` HTTP header
 * on every API call.
 *
 * If the backend generates a new session ID (e.g. on first contact), it is
 * returned in the `X-Session-ID` response header and stored for future use.
 */

import { baseScoped } from "@/lib/base-path";
import { randomId } from "@/lib/random-id";

const SESSION_STORAGE_KEY = baseScoped("kubeglass-session-id");

/** Module-level cache to avoid reading localStorage on every API request/response. */
let _cachedSessionId: string | null = null;

/**
 * Retrieve the current session ID from `sessionStorage`, creating one
 * if none exists.
 *
 * Includes an SSR guard - returns an empty string when `window` is
 * not available (e.g. during server-side rendering).
 */
export function getSessionId(): string {
  if (typeof window === 'undefined') return '';
  if (_cachedSessionId) return _cachedSessionId;
  try {
    let id = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!id) {
      id = randomId();
      sessionStorage.setItem(SESSION_STORAGE_KEY, id);
    }
    _cachedSessionId = id;
    return id;
  } catch {
    // sessionStorage may throw in private browsing or when quota is exceeded.
    // Return an ephemeral session ID - it won't persist across refreshes
    // but keeps the app functional.
    return randomId();
  }
}

/** Forgets the tab's session ID, so the next request starts a new session (signing out). */
export function forgetSessionId(): void {
  _cachedSessionId = null;
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Storage unavailable: nothing was kept.
  }
}

/**
 * Update the locally stored session ID.
 *
 * Called when the backend returns a new session ID in its response header
 * (e.g. the previous session was expired server-side).
 *
 * Includes an SSR guard - no-ops when `window` is not available.
 */
export function setSessionId(id: string): void {
  if (typeof window === 'undefined') return;
  _cachedSessionId = id;
  try {
    sessionStorage.setItem(SESSION_STORAGE_KEY, id);
  } catch {
    // sessionStorage may throw in private browsing or when quota is exceeded.
    // Silently drop - the session ID will be ephemeral for this page load.
  }
}

/**
 * Inject the `X-Session-ID` header into a Headers or plain-object header map.
 *
 * @example
 * ```ts
 * const headers = injectSessionHeader({ "Content-Type": "application/json" });
 * fetch("/api/v1/contexts", { headers });
 * ```
 */
export function injectSessionHeader(
  existing?: HeadersInit
): Record<string, string> {
  const sessionId = getSessionId();
  const merged: Record<string, string> = {};

  if (existing) {
    if (existing instanceof Headers) {
      existing.forEach((value, key) => {
        merged[key] = value;
      });
    } else if (Array.isArray(existing)) {
      for (const [key, value] of existing) {
        merged[key] = value;
      }
    } else {
      Object.assign(merged, existing);
    }
  }

  merged["X-Session-ID"] = sessionId;
  return merged;
}

/**
 * Sent on window with the cluster this tab's session is on, when the server
 * refuses a request or a socket because the tab shows another (its session
 * was replaced, say). The app then shows the session's cluster (App.tsx).
 */
export const SESSION_CONTEXT_EVENT = "kubeglass:session-context";

/** Tells the app that this tab's session is on cluster (SESSION_CONTEXT_EVENT). */
export function followSessionContext(cluster: string): void {
  if (cluster && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<string>(SESSION_CONTEXT_EVENT, { detail: cluster }));
  }
}

/** UUID v4 format validator for server-returned session IDs. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Process a fetch Response to capture any backend-issued session ID.
 *
 * If the response contains an `X-Session-ID` header that differs from our
 * stored value and passes UUID format validation, update sessionStorage
 * so subsequent requests use the new ID.
 */
export function captureSessionFromResponse(response: Response): void {
  const serverSessionId = response.headers.get("X-Session-ID");
  if (
    serverSessionId &&
    serverSessionId !== getSessionId() &&
    UUID_RE.test(serverSessionId)
  ) {
    setSessionId(serverSessionId);
  }
}
