// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Sign-in for the auth modes where KubeGlass signs people in itself: "oidc"
 * (an OpenID Connect provider) and "token" (a pasted Kubernetes token).
 *
 * The server keeps the session and its tokens; the browser holds only an
 * httpOnly cookie, so nothing here can read a token. GET /auth/session says
 * whether this browser is signed in and gives the CSRF token that requests
 * which change something must send in X-CSRF-Token.
 */
import { BASE_PATH, baseScoped, withBase, withoutBase } from "@/lib/base-path";
import { isDemoMode as isDemoModeEnabled } from "@/lib/demoMode";
import { forgetSessionId } from "@/lib/sessionInterceptor";
import { leaveForApp, resumeUnloadGuards } from "@/lib/unload-guard";

// As in api.ts, which imports this module (importing api.ts here would make
// a cycle).
const BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? BASE_PATH;

/** What GET /auth/session answers. */
export interface AuthSession {
  /** The server's auth mode: local, impersonation, oidc or token. */
  mode: string;
  /** The OIDC provider's name, for "Sign in with …". */
  provider?: string;
  signedIn: boolean;
  user?: string;
  /**
   * False when KubeGlass doesn't sign people in itself. In oidc mode that
   * means sign-in isn't set up (no redirect URI) and only bearer tokens,
   * say from a proxy in front, work.
   */
  browserSignIn?: boolean;
  csrfToken?: string;
  /**
   * The browser sent more than one session cookie, which the server
   * refuses: another site under the domain may have set one.
   */
  cookieConflict?: boolean;
}

export const SIGN_IN_PATH = "/sign-in";

/**
 * Where the identity provider's tab lands after Add cluster › SSO
 * (internal/api/connect_handlers.go). It is a page of its own, outside the
 * app and its sign-in, so it shows whether the tab is signed in or not.
 */
export const SSO_DONE_PATH = "/connect/sso-done";
export const CSRF_HEADER = "X-CSRF-Token";
/** Set just before signing out, so the sign-in page can say so: how ("here" or "elsewhere") and when, as how:time. */
const SIGNED_OUT_KEY = baseScoped("kubeglass-signed-out");
/**
 * How long a sign-out's mark says so. The sign-in page comes right after
 * the sign-out, after the provider's own sign-out page at most; a mark
 * older than this is from a sign-out that didn't get there.
 */
const SIGNED_OUT_MARK_MS = 10 * 60_000;

/** Marks that this tab signed out, here or in another tab, for the sign-in page. */
function markSignedOut(how: "here" | "elsewhere"): void {
  try {
    sessionStorage.setItem(SIGNED_OUT_KEY, `${how}:${Date.now()}`);
  } catch {
    // Storage unavailable: the sign-in page just won't say why.
  }
}

/** What a mark says, when it is recent. */
function readSignedOut(value: string | null): "here" | "elsewhere" | undefined {
  // "1" is what the build before kept for a sign-out here.
  if (value === "1") return "here";
  const [how, at] = (value ?? "").split(":");
  const age = Date.now() - Number(at);
  if ((how !== "here" && how !== "elsewhere") || !(age >= 0 && age < SIGNED_OUT_MARK_MS)) return undefined;
  return how;
}

let session: AuthSession | null = null;

/** The session as the server last described it, or null before initAuth. */
export function authSession(): AuthSession | null {
  return session;
}

/** Replaces the known session (tests, and after signing in). */
export function setAuthSession(next: AuthSession | null): void {
  session = next;
}

/** Whether KubeGlass signs people in itself in this auth mode. */
export function usesSignIn(mode: string | undefined): boolean {
  return mode === "oidc" || mode === "token";
}

/**
 * Whether KubeGlass keeps this browser's session itself, so signing out
 * goes to /auth/logout: oidc and token modes, unless oidc sign-in isn't
 * set up.
 */
export function ownsSession(s: AuthSession | null): boolean {
  return !!s && usesSignIn(s.mode) && s.browserSignIn !== false;
}

/**
 * Asks the server about this browser's session. Called once before the
 * first render, which waits for it, so it gives up after 2 s; the demo
 * needs no sign-in. If the server can't be reached (or is the demo or setup
 * server, which answers with the page) the app starts anyway and shows
 * that.
 */
export async function initAuth(): Promise<void> {
  if (isDemoModeEnabled()) return;
  try {
    const res = await fetch(`${BASE_URL}/auth/session`, {
      credentials: "same-origin",
      cache: "no-store",
      signal: AbortSignal.timeout(2000),
    });
    if (res.ok) session = (await res.json()) as AuthSession;
  } catch {
    // Unreachable server: the connection banner explains it.
  }
}

// eslint-disable-next-line no-control-regex -- control characters are what this refuses
const UNSAFE_CHARS = /[\u0000-\u001f\u007f\\]/;

/**
 * Returns next when it is a path on this site, and "/" otherwise: the same
 * rule the server applies, so a link can't send someone to another site
 * after they sign in. next is an app path, without the base path; the server
 * redirects to it under the base path. "." and ".." segments, escaped or not,
 * are refused: under /kubeglass, /../grafana/ would leave KubeGlass.
 */
export function safeNext(next: string | null | undefined): string {
  if (!next || next.length > 2048 || !next.startsWith("/") || next.startsWith("//")) return "/";
  if (UNSAFE_CHARS.test(next)) return "/";
  let path: string;
  try {
    // Decoded, as the server compares it: %2e is ".", %2f "/".
    path = decodeURIComponent(next.split(/[?#]/, 1)[0] ?? "");
  } catch {
    return "/";
  }
  if (path.startsWith("//") || UNSAFE_CHARS.test(path)) return "/";
  if (path.split("/").some((seg) => seg === "." || seg === "..")) return "/";
  if (path === SIGN_IN_PATH || path.startsWith("/auth/")) return "/";
  return next;
}

/** Where the browser is now (an app path), to come back to after signing in. */
export function currentPath(): string {
  const { pathname, search, hash } = window.location;
  return withoutBase(pathname) + search + hash;
}

/** The sign-in page's app path, returning to next afterward. */
export function signInHref(next: string, reason?: "expired"): string {
  const q = new URLSearchParams();
  const safe = safeNext(next);
  if (safe !== "/") q.set("next", safe);
  if (reason) q.set("reason", reason);
  const qs = q.toString();
  return qs ? `${SIGN_IN_PATH}?${qs}` : SIGN_IN_PATH;
}

/** The server endpoint that starts an OIDC sign-in. */
export function loginHref(next: string): string {
  return `${BASE_URL}/auth/login?next=${encodeURIComponent(safeNext(next))}`;
}

/**
 * Why this browser can't stay signed in, which another trip to the sign-in
 * page wouldn't fix: the server got more than one session cookie
 * ("cookie_conflict"), or it asked for a sign-in again right after the
 * sign-in page sent the browser back signed in ("sign_in_loop"). The sign-in
 * page shows what to do instead of the app (Root).
 */
export type SignInProblem = "cookie_conflict" | "sign_in_loop";

let problem: SignInProblem | null = null;
const problemListeners = new Set<() => void>();

/** The sign-in problem this page has run into, or null. */
export function signInProblem(): SignInProblem | null {
  return problem;
}

/** Calls listener when the sign-in problem changes; returns the unsubscribe. */
export function subscribeSignInProblem(listener: () => void): () => void {
  problemListeners.add(listener);
  return () => problemListeners.delete(listener);
}

/** Records a sign-in problem (null clears it, for tests). */
export function reportSignInProblem(next: SignInProblem | null): void {
  if (problem === next) return;
  problem = next;
  for (const listener of problemListeners) listener();
}

let redirecting = false;
/** When this tab last went to the sign-in page for a request the server refused. */
const REDIRECTED_KEY = baseScoped("kubeglass-sign-in-redirect");
/** A refusal this soon after coming back signed in is a loop. */
const LOOP_WINDOW_MS = 60_000;

function recentlyRedirected(now: number): boolean {
  try {
    const at = Number(sessionStorage.getItem(REDIRECTED_KEY));
    return at > 0 && now - at < LOOP_WINDOW_MS;
  } catch {
    return false;
  }
}

/**
 * Sends the browser to the sign-in page, which brings it back here after.
 * A full page load, so nothing of the ended session stays in memory. When
 * this page loaded signed in, shortly after such a trip, the server is
 * refusing a sign-in the browser has: going round again would only come
 * back here, so the sign-in page's advice shows instead.
 */
export function redirectToSignIn(reason?: "expired"): void {
  if (redirecting || problem || signingOutHere()) return;
  const now = Date.now();
  if (session?.signedIn && recentlyRedirected(now)) {
    reportSignInProblem("sign_in_loop");
    return;
  }
  redirecting = true;
  try {
    sessionStorage.setItem(REDIRECTED_KEY, String(now));
  } catch {
    // Storage unavailable: a loop isn't caught, as before.
  }
  // A live shell doesn't hold it at the browser's prompt; edits not applied do.
  leaveForApp();
  window.location.assign(withBase(signInHref(currentPath(), reason)));
}

/**
 * Forgets the last trip to the sign-in page. The sign-in page calls it when
 * it finds this browser signed out: a real sign-in follows, and the server
 * refusing a request soon after that is a sign-in that ended quickly (a
 * token about to expire, a restart without a volume), not a loop. The loop
 * the guard stops is the sign-in page sending the browser straight back,
 * signed in.
 */
export function forgetSignInRedirect(): void {
  try {
    sessionStorage.removeItem(REDIRECTED_KEY);
  } catch {
    // Storage unavailable: nothing was kept.
  }
}

/** For tests: allow another redirect, and forget the last one and any problem. */
export function resetSignInRedirect(): void {
  redirecting = false;
  problem = null;
  leaving?.end();
  try {
    sessionStorage.removeItem(REDIRECTED_KEY);
  } catch {
    // Storage unavailable.
  }
}

/** Whether an API error says the browser sent more than one session cookie, which signing in again doesn't fix. */
export function isCookieConflict(status: number, body: unknown): boolean {
  return status === 401 && typeof body === "object" && body !== null && (body as { error?: unknown }).error === "cookie_conflict";
}

/**
 * Acts on an answer that says this browser isn't signed in: a cookie
 * conflict shows the sign-in page's advice, a sign-in that ended goes to the
 * sign-in page. Returns whether the answer was one of those.
 */
export function handleSignInFailure(status: number, body: unknown): boolean {
  if (isCookieConflict(status, body)) {
    reportSignInProblem("cookie_conflict");
    return true;
  }
  if (needsSignIn(status, body)) {
    redirectToSignIn("expired");
    return true;
  }
  return false;
}

/**
 * Whether an API error means the person must sign in (again). The server
 * says so with sign_in_required, which only modes with sign-in send (also
 * when the page loaded while the server was down); in token mode any 401
 * means the cluster stopped accepting the pasted token. Other 401s, from a
 * cluster refusing KubeGlass itself, must not send anyone round in circles.
 */
export function needsSignIn(status: number, body: unknown): boolean {
  if (status !== 401 || isCookieConflict(status, body)) return false;
  const code = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  if (code === "sign_in_required") return true;
  return session?.mode === "token";
}

/** The CSRF header for a request that changes something. */
export function csrfHeaders(): Record<string, string> {
  return session?.csrfToken ? { [CSRF_HEADER]: session.csrfToken } : {};
}

/**
 * What to do before the first render: the app path to go to instead, or
 * null to render here. path is the app path the browser is on. Signed-out
 * visitors go to the sign-in page, except from SSO_DONE_PATH; signed-in
 * ones don't stay on it.
 */
export function bootRedirect(path: string, search: string): string | null {
  if (!session || path === SSO_DONE_PATH) return null;
  const onSignIn = path === SIGN_IN_PATH;
  if (!usesSignIn(session.mode)) return onSignIn ? "/" : null;
  if (!session.signedIn && !onSignIn) return signInHref(path + search + window.location.hash);
  if (session.signedIn && onSignIn) return safeNext(new URLSearchParams(search).get("next"));
  return null;
}

/** Whether the sign-in page should render instead of the app, on the app path path. */
export function showsSignInPage(path: string): boolean {
  return path === SIGN_IN_PATH && !!session && usesSignIn(session.mode) && !session.signedIn;
}

/** A pageswap event's view transition, where the browser has them (animations.css asks for them). */
interface PageSwap extends Event {
  viewTransition?: { skipTransition(): void; finished: Promise<unknown> } | null;
}

/**
 * A sign-out starts no view transition into the page it goes to: that
 * page goes on to the provider at once, which aborted the transition with
 * an uncaught InvalidStateError.
 */
function skipTransitionOut(e: Event): void {
  const transition = (e as PageSwap).viewTransition;
  if (!transition) return;
  transition.finished.catch(() => {});
  transition.skipTransition();
}

/**
 * How long a sign-out waits for its page to go before it counts as having
 * stayed, when nobody uses the page meanwhile. The form post can take long
 * (the server waits for a token refresh under way), and nothing holds it
 * at a prompt: the app asked about unsaved work itself (lib/unload-guard).
 */
const SIGN_OUT_STAYS_MS = 60_000;

/** A navigation under way that takes the page away: a sign-out here, or to the proxy's sign-out page. */
let leaving: { signOut: boolean; end: () => void } | undefined;

/**
 * Whether this tab is signing out: its form post is on its way. The server
 * closes the tab's sockets as it ends the session, before its answer comes;
 * they mustn't send the tab elsewhere, nor say it signed out in another tab.
 */
export function signingOutHere(): boolean {
  return leaving?.signOut === true;
}

/**
 * Waits for a navigation to take the page away: onLeave runs at pagehide.
 * The page shows it stayed (the navigation never came) when the person
 * uses it again, the first key or pointer press after this, or after
 * SIGN_OUT_STAYS_MS: onStay runs then, and the page is one like any other
 * again, its "leave this page?" prompts back.
 */
function awaitLeaving(signOut: boolean, onLeave: () => void, onStay: () => void): void {
  leaving?.end();
  const left = () => {
    end();
    onLeave();
  };
  const stayed = () => {
    end();
    resumeUnloadGuards();
    onStay();
  };
  const timer = setTimeout(stayed, SIGN_OUT_STAYS_MS);
  // From the next task on: the press that started this, if one did, is done by then.
  const listen = setTimeout(() => {
    window.addEventListener("pointerdown", stayed, true);
    window.addEventListener("keydown", stayed, true);
  });
  function end() {
    clearTimeout(timer);
    clearTimeout(listen);
    window.removeEventListener("pagehide", left);
    window.removeEventListener("pointerdown", stayed, true);
    window.removeEventListener("keydown", stayed, true);
    if (leaving === current) leaving = undefined;
  }
  const current = { signOut, end };
  leaving = current;
  window.addEventListener("pagehide", left);
}

/** What the page forgets when the user signs out (forgetOnSignOut). */
const forgetters = new Set<() => void>();

/**
 * Registers something the page forgets as the user signs out, here or in
 * another tab, such as the commands typed in shells it keeps in memory: a
 * page the browser brings back from its cache mustn't still show them.
 */
export function forgetOnSignOut(forget: () => void): () => void {
  forgetters.add(forget);
  return () => forgetters.delete(forget);
}

function forgetAll(): void {
  for (const forget of forgetters) {
    try {
      forget();
    } catch {
      // One that fails doesn't keep the others from forgetting.
    }
  }
}

/**
 * Signs out with a form post, a full navigation: when the provider supports
 * it, the server answers with a page that signs out there too. Ask about
 * work the page would lose first (UserMenu does), and stand the browser's
 * own prompts down: one would hold the post.
 */
export function signOut(): void {
  forgetAll();
  markSignedOut("here");
  window.addEventListener("pageswap", skipTransitionOut, { once: true });
  awaitLeaving(true, forgetSessionId, () => {
    window.removeEventListener("pageswap", skipTransitionOut);
    try {
      if (readSignedOut(sessionStorage.getItem(SIGNED_OUT_KEY)) === "here") sessionStorage.removeItem(SIGNED_OUT_KEY);
    } catch {
      // Storage unavailable: nothing was kept.
    }
  });
  const form = document.createElement("form");
  form.method = "post";
  form.action = `${BASE_URL}/auth/logout`;
  const csrf = document.createElement("input");
  csrf.type = "hidden";
  csrf.name = "csrf";
  csrf.value = session?.csrfToken ?? "";
  form.append(csrf);
  document.body.append(form);
  form.submit();
}

/**
 * Goes to the authenticating proxy's sign-out page (logout_url). The tab's
 * session goes once the page does, as with signOut, and stays when the
 * page stays.
 */
export function goToSignOutPage(url: string): void {
  forgetAll();
  awaitLeaving(false, forgetSessionId, () => {});
  window.location.href = url;
}

/**
 * The sign-out that brought this tab to the sign-in page, read once: here,
 * or in another tab (signedOutElsewhere), or none.
 */
export function takeSignedOut(): "here" | "elsewhere" | undefined {
  try {
    const was = sessionStorage.getItem(SIGNED_OUT_KEY);
    sessionStorage.removeItem(SIGNED_OUT_KEY);
    return readSignedOut(was);
  } catch {
    return undefined;
  }
}

/**
 * The session this tab used was signed out in another tab: the server
 * closed this tab's sockets saying so (lib/ws-url). It goes to the sign-in
 * page, which says why, as a request refused for the ended session would
 * send it there a little later.
 */
export function signedOutElsewhere(): void {
  if (redirecting || signingOutHere()) return;
  forgetAll();
  markSignedOut("elsewhere");
  forgetSessionId();
  redirectToSignIn();
}

export type TokenSignInResult = { ok: true } | { ok: false; code: string; message?: string };

/** Signs in with a pasted Kubernetes token (token mode). */
export async function signInWithToken(token: string): Promise<TokenSignInResult> {
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}/auth/token`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return { ok: false, code: "network" };
  }
  if (res.ok) return { ok: true };
  const body = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
  return { ok: false, code: body?.error ?? "unknown", message: body?.message };
}

/** Error codes the server puts on /sign-in?error=, and token sign-in codes. */
export const SIGN_IN_ERROR_CODES = [
  "state", "denied", "provider", "exchange", "token", "internal",
  "token_rejected", "invalid_token", "cluster_unreachable", "csrf_failed", "network",
] as const;
export type SignInErrorCode = (typeof SIGN_IN_ERROR_CODES)[number];

export function isSignInErrorCode(code: string | null | undefined): code is SignInErrorCode {
  return !!code && (SIGN_IN_ERROR_CODES as readonly string[]).includes(code);
}
