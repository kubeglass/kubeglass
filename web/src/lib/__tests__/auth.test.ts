// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type AuthSession,
  authSession,
  bootRedirect,
  csrfHeaders,
  forgetOnSignOut,
  goToSignOutPage,
  handleSignInFailure,
  initAuth,
  loginHref,
  needsSignIn,
  ownsSession,
  resetSignInRedirect,
  safeNext,
  setAuthSession,
  showsSignInPage,
  signedOutElsewhere,
  signingOutHere,
  signInHref,
  signInProblem,
  signInWithToken,
  signOut,
  takeSignedOut,
} from "../auth";
import { setDemoMode } from "../demoMode";
import { holdUnload, standDownUnloadGuards } from "../unload-guard";

beforeEach(() => {
  setAuthSession(null);
  setDemoMode(false);
  sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("safeNext", () => {
  it.each([
    ["/resources/pods?view=table#x", "/resources/pods?view=table#x"],
    ["/", "/"],
    [null, "/"],
    ["", "/"],
    ["//evil.example.com", "/"],
    ["/\\evil.example.com", "/"],
    ["https://evil.example.com", "/"],
    ["javascript:alert(1)", "/"],
    ["/a\nb", "/"],
    ["/sign-in?next=/x", "/"],
    ["/auth/logout", "/"],
    // Out of the base path, escaped or not.
    ["/../grafana/", "/"],
    ["/%2e%2e/grafana/", "/"],
    ["/%2E%2E/grafana/", "/"],
    ["/.%2e/grafana/", "/"],
    ["/resources/../../x", "/"],
    ["/resources/%2e%2e%2f..", "/"],
    ["/./resources", "/"],
    ["/resources/.", "/"],
    ["/%2fevil.example.com", "/"],
    ["/%5cevil.example.com", "/"],
    ["/%0aevil", "/"],
    ["/%73ign-in", "/"],
    ["/%E0%A4%A", "/"],
    // Dots that aren't segments of their own are names.
    ["/resources/configmaps/shop/app.config", "/resources/configmaps/shop/app.config"],
    ["/resources/x/..y", "/resources/x/..y"],
    ["/timeline?q=../x", "/timeline?q=../x"],
  ])("safeNext(%j) is %j", (input, want) => {
    expect(safeNext(input)).toBe(want);
  });
});

describe("links", () => {
  it("returns to the page after signing in", () => {
    expect(signInHref("/apps?tab=helm")).toBe("/sign-in?next=%2Fapps%3Ftab%3Dhelm");
    expect(signInHref("/", "expired")).toBe("/sign-in?reason=expired");
    expect(signInHref("//evil.example.com")).toBe("/sign-in");
    expect(loginHref("/apps")).toBe("/auth/login?next=%2Fapps");
    expect(loginHref("https://evil.example.com")).toBe("/auth/login?next=%2F");
  });
});

describe("bootRedirect", () => {
  it("sends signed-out visitors to the sign-in page, keeping where they were", () => {
    setAuthSession({ mode: "oidc", signedIn: false, provider: "Dex" });
    window.history.replaceState(null, "", "/resources/pods#logs");
    expect(bootRedirect("/resources/pods", "")).toBe("/sign-in?next=%2Fresources%2Fpods%23logs");
    expect(bootRedirect("/sign-in", "?next=/apps")).toBeNull();
    expect(showsSignInPage("/sign-in")).toBe(true);
  });

  it("leaves the SSO sign-in's tab on its page, signed in or not", () => {
    setAuthSession({ mode: "oidc", signedIn: false, provider: "Dex" });
    expect(bootRedirect("/connect/sso-done", "?result=ok")).toBeNull();
    setAuthSession({ mode: "token", signedIn: false });
    expect(bootRedirect("/connect/sso-done", "?result=failed&error=access_denied")).toBeNull();
  });

  it("moves signed-in visitors off the sign-in page", () => {
    setAuthSession({ mode: "token", signedIn: true });
    expect(bootRedirect("/sign-in", "?next=%2Fapps")).toBe("/apps");
    expect(bootRedirect("/sign-in", "?next=https://evil.example.com")).toBe("/");
    expect(bootRedirect("/apps", "")).toBeNull();
    expect(showsSignInPage("/sign-in")).toBe(false);
  });

  it("has nothing to do in modes without sign-in", () => {
    setAuthSession({ mode: "local", signedIn: true });
    expect(bootRedirect("/apps", "")).toBeNull();
    expect(bootRedirect("/sign-in", "")).toBe("/");
    setAuthSession(null);
    expect(bootRedirect("/apps", "")).toBeNull();
  });
});

describe("oidc with bearer tokens only", () => {
  it("shows the sign-in page, which says sign-in isn't set up, to visitors without a token", () => {
    setAuthSession({ mode: "oidc", signedIn: false, browserSignIn: false });
    expect(bootRedirect("/apps", "")).toBe("/sign-in?next=%2Fapps");
    expect(showsSignInPage("/sign-in")).toBe(true);
  });

  it("lets in a browser whose proxy adds a valid token", () => {
    setAuthSession({ mode: "oidc", signedIn: true, user: "jane", browserSignIn: false });
    expect(bootRedirect("/apps", "")).toBeNull();
    expect(bootRedirect("/sign-in", "?next=%2Fapps")).toBe("/apps");
  });

  it("doesn't own the session or send people round on a 401", () => {
    const bearerOnly = { mode: "oidc", signedIn: true, browserSignIn: false };
    expect(ownsSession(bearerOnly)).toBe(false);
    expect(ownsSession({ mode: "oidc", signedIn: true, browserSignIn: true })).toBe(true);
    expect(ownsSession({ mode: "token", signedIn: true })).toBe(true);
    expect(ownsSession({ mode: "local", signedIn: true, browserSignIn: false })).toBe(false);
    expect(ownsSession(null)).toBe(false);
    setAuthSession(bearerOnly);
    expect(needsSignIn(401, { error: "unauthorized" })).toBe(false);
  });
});

describe("needsSignIn", () => {
  it("is the server's sign_in_required, or any 401 in token mode", () => {
    setAuthSession({ mode: "oidc", signedIn: true });
    expect(needsSignIn(401, { error: "sign_in_required" })).toBe(true);
    expect(needsSignIn(401, { error: "unauthorized" })).toBe(false);
    expect(needsSignIn(403, { error: "sign_in_required" })).toBe(false);
    setAuthSession({ mode: "token", signedIn: true });
    expect(needsSignIn(401, "Unauthorized")).toBe(true);
    setAuthSession({ mode: "impersonation", signedIn: true });
    expect(needsSignIn(401, { error: "unauthorized" })).toBe(false);
    // The page loaded while the server was down, so the mode is unknown.
    setAuthSession(null);
    expect(needsSignIn(401, { error: "sign_in_required" })).toBe(true);
    expect(needsSignIn(401, { error: "unauthorized" })).toBe(false);
  });
});

describe("initAuth", () => {
  it("asks the server about the session with the cookie and no cache", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ mode: "oidc", signedIn: true, csrfToken: "c1" })));
    globalThis.fetch = fetchMock;
    await initAuth();
    expect(fetchMock).toHaveBeenCalledWith("/auth/session", expect.objectContaining({ credentials: "same-origin", cache: "no-store" }));
    expect(authSession()?.csrfToken).toBe("c1");
    expect(csrfHeaders()).toEqual({ "X-CSRF-Token": "c1" });
  });

  it("asks nothing in the demo", async () => {
    setDemoMode(true);
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock;
    await initAuth();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(authSession()).toBeNull();
  });

  it("starts the app anyway when the server doesn't answer", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    await initAuth();
    expect(authSession()).toBeNull();
  });
});

describe("redirectToSignIn", () => {
  // Each import is a page load; sessionStorage outlives them, as in the tab.
  async function pageLoad(session: AuthSession) {
    vi.resetModules();
    const auth = await import("../auth");
    auth.setAuthSession(session);
    return auth;
  }

  it("goes to the sign-in page once, and not round again when the server refuses the sign-in it came back with", async () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, pathname: "/apps", search: "", hash: "" });
    const first = await pageLoad({ mode: "oidc", signedIn: true });
    first.redirectToSignIn("expired");
    expect(assign).toHaveBeenCalledOnce();

    const second = await pageLoad({ mode: "oidc", signedIn: true });
    second.redirectToSignIn("expired");
    expect(assign).toHaveBeenCalledOnce();
    expect(second.signInProblem()).toBe("sign_in_loop");
  });

  it("goes to the sign-in page again for a sign-in that ended soon after a real one", async () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, pathname: "/apps", search: "", hash: "" });
    (await pageLoad({ mode: "token", signedIn: true })).redirectToSignIn("expired");
    // The sign-in page found the browser signed out, and the person signed in.
    (await pageLoad({ mode: "token", signedIn: false })).forgetSignInRedirect();
    const after = await pageLoad({ mode: "token", signedIn: true });
    after.redirectToSignIn("expired");
    expect(assign).toHaveBeenCalledTimes(2);
    expect(after.signInProblem()).toBeNull();
  });

  it("goes to the sign-in page when the last trip there was a while ago, or the page loaded signed out", async () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, pathname: "/apps", search: "", hash: "" });
    sessionStorage.setItem("kubeglass-sign-in-redirect", String(Date.now() - 5 * 60_000));
    (await pageLoad({ mode: "oidc", signedIn: true })).redirectToSignIn("expired");
    (await pageLoad({ mode: "oidc", signedIn: false })).redirectToSignIn("expired");
    expect(assign).toHaveBeenCalledTimes(2);
  });
});

describe("handleSignInFailure", () => {
  afterEach(() => resetSignInRedirect());

  it("shows the advice for two session cookies, which signing in again wouldn't fix", () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign });
    setAuthSession({ mode: "token", signedIn: true });
    expect(needsSignIn(401, { error: "cookie_conflict" })).toBe(false);
    expect(handleSignInFailure(401, { error: "cookie_conflict" })).toBe(true);
    expect(signInProblem()).toBe("cookie_conflict");
    expect(assign).not.toHaveBeenCalled();
    expect(handleSignInFailure(500, { error: "internal" })).toBe(false);
  });
});

describe("signOut", () => {
  it("posts a form with the CSRF token, and remembers it signed out", () => {
    setAuthSession({ mode: "oidc", signedIn: true, csrfToken: "c1" });
    sessionStorage.setItem("kubeglass-session-id", "tab-1");
    const submit = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
    signOut();
    const form = document.querySelector<HTMLFormElement>('form[action="/auth/logout"]');
    expect(form?.method).toBe("post");
    expect(form?.querySelector<HTMLInputElement>('input[name="csrf"]')?.value).toBe("c1");
    expect(submit).toHaveBeenCalledOnce();
    // The tab's session goes as the page leaves with the sign-out.
    expect(sessionStorage.getItem("kubeglass-session-id")).toBe("tab-1");
    window.dispatchEvent(new Event("pagehide"));
    expect(sessionStorage.getItem("kubeglass-session-id")).toBeNull();
    expect(takeSignedOut()).toBe("here");
    expect(takeSignedOut()).toBeUndefined();
    form?.remove();
    resetSignInRedirect();
  });

  // Kept more than ten seconds at a "Leave site?" prompt, or by a slow post, the socket's close sent the
  // tab to the sign-in page in place of the post's answer: the provider's sign-out page never loaded.
  it("waits as long as the post takes, and is a page like any other once it is used again", () => {
    vi.useFakeTimers();
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, pathname: "/apps", search: "", hash: "" });
    try {
      setAuthSession({ mode: "token", signedIn: true, csrfToken: "c1" });
      sessionStorage.setItem("kubeglass-session-id", "tab-1");
      vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
      signOut();
      // The key that chose Sign out isn't the page being used again.
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      vi.advanceTimersByTime(30_000);
      expect(signingOutHere()).toBe(true);
      signedOutElsewhere();
      expect(assign).not.toHaveBeenCalled();

      window.dispatchEvent(new Event("pointerdown"));
      expect(signingOutHere()).toBe(false);
      // It kept its session, and forgot that it signed out.
      expect(sessionStorage.getItem("kubeglass-session-id")).toBe("tab-1");
      expect(sessionStorage.getItem("kubeglass-signed-out")).toBeNull();
      // A later pageswap starts its transition, and a later pagehide keeps the session.
      const transition = { skipTransition: vi.fn(), finished: Promise.resolve() };
      window.dispatchEvent(Object.assign(new Event("pageswap"), { viewTransition: transition }));
      expect(transition.skipTransition).not.toHaveBeenCalled();
      window.dispatchEvent(new Event("pagehide"));
      expect(sessionStorage.getItem("kubeglass-session-id")).toBe("tab-1");
      // A sign-out in another tab now sends it to the sign-in page.
      signedOutElsewhere();
      expect(assign).toHaveBeenCalledWith("/sign-in?next=%2Fapps");
      document.querySelector('form[action="/auth/logout"]')?.remove();
    } finally {
      vi.useRealTimers();
      resetSignInRedirect();
    }
  });

  it("counts as having stayed after a minute nobody used the page, and the browser asks before leaving again", () => {
    vi.useFakeTimers();
    const release = holdUnload();
    try {
      setAuthSession({ mode: "token", signedIn: true, csrfToken: "c1" });
      vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
      standDownUnloadGuards();
      signOut();
      const unload = () => {
        const e = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(e);
        return e.defaultPrevented;
      };
      expect(unload()).toBe(false);
      vi.advanceTimersByTime(59_000);
      expect(signingOutHere()).toBe(true);
      vi.advanceTimersByTime(1_000);
      expect(signingOutHere()).toBe(false);
      expect(unload()).toBe(true);
      document.querySelector('form[action="/auth/logout"]')?.remove();
    } finally {
      release();
      vi.useRealTimers();
      resetSignInRedirect();
    }
  });

  // A mark left by a sign-out that never got to the sign-in page said "You signed out" hours later.
  it("says it signed out only for a recent sign-out", () => {
    sessionStorage.setItem("kubeglass-signed-out", `here:${Date.now() - 11 * 60_000}`);
    expect(takeSignedOut()).toBeUndefined();
    sessionStorage.setItem("kubeglass-signed-out", `elsewhere:${Date.now() - 60_000}`);
    expect(takeSignedOut()).toBe("elsewhere");
    sessionStorage.setItem("kubeglass-signed-out", "here");
    expect(takeSignedOut()).toBeUndefined();
  });

  // Behind a proxy the tab forgot its session before leaving, so a page that stayed lost its cluster.
  it("forgets the tab's session as it leaves for the proxy's sign-out page, not before", () => {
    const location = { ...window.location, href: "http://localhost/apps" };
    vi.spyOn(window, "location", "get").mockReturnValue(location);
    sessionStorage.setItem("kubeglass-session-id", "tab-1");
    try {
      goToSignOutPage("https://proxy.example.com/sign_out");
      expect(location.href).toBe("https://proxy.example.com/sign_out");
      expect(signingOutHere()).toBe(false);
      expect(sessionStorage.getItem("kubeglass-session-id")).toBe("tab-1");
      window.dispatchEvent(new Event("pagehide"));
      expect(sessionStorage.getItem("kubeglass-session-id")).toBeNull();
    } finally {
      resetSignInRedirect();
    }
  });

  it("reads the build before's mark of a sign-out here", () => {
    sessionStorage.setItem("kubeglass-signed-out", "1");
    expect(takeSignedOut()).toBe("here");
  });

  // Its own sockets close as the server ends the session, before the answer to the sign-out comes.
  it("doesn't leave for the sign-in page while its own sign-out is on its way", () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, pathname: "/apps", search: "", hash: "" });
    setAuthSession({ mode: "token", signedIn: true, csrfToken: "c1" });
    vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
    signOut();
    signedOutElsewhere();
    expect(assign).not.toHaveBeenCalled();
    expect(takeSignedOut()).toBe("here");
    document.querySelector('form[action="/auth/logout"]')?.remove();
    resetSignInRedirect();
  });
});

describe("leaving the app", () => {
  afterEach(() => resetSignInRedirect());

  // OIDC sign-out on a phone threw "InvalidStateError: Transition was aborted because of invalid state".
  it("starts no view transition into the page a sign-out goes to", () => {
    setAuthSession({ mode: "oidc", signedIn: true, csrfToken: "c1" });
    vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
    const swap = () => {
      const transition = { skipTransition: vi.fn(), finished: Promise.resolve() };
      window.dispatchEvent(Object.assign(new Event("pageswap"), { viewTransition: transition }));
      return transition.skipTransition;
    };
    signOut();
    expect(swap()).toHaveBeenCalledOnce();
    document.querySelector('form[action="/auth/logout"]')?.remove();
  });
});

describe("forgetOnSignOut", () => {
  afterEach(() => resetSignInRedirect());

  it("forgets on every way of signing out, and a forgetter that fails doesn't stop the rest", () => {
    vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign: vi.fn(), pathname: "/", search: "", hash: "" });
    const forgot = vi.fn();
    const stopFailing = forgetOnSignOut(() => { throw new Error("no"); });
    const stop = forgetOnSignOut(forgot);
    signOut();
    window.dispatchEvent(new Event("pagehide"));
    expect(forgot).toHaveBeenCalledTimes(1);
    goToSignOutPage("https://proxy.example/logout");
    window.dispatchEvent(new Event("pagehide"));
    expect(forgot).toHaveBeenCalledTimes(2);
    signedOutElsewhere();
    expect(forgot).toHaveBeenCalledTimes(3);
    stop();
    stopFailing();
  });
});

describe("signedOutElsewhere", () => {
  afterEach(() => resetSignInRedirect());

  it("goes to the sign-in page, which then says the person signed out in another tab", () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, pathname: "/apps", search: "", hash: "" });
    setAuthSession({ mode: "oidc", signedIn: true });
    signedOutElsewhere();
    expect(assign).toHaveBeenCalledWith("/sign-in?next=%2Fapps");
    expect(takeSignedOut()).toBe("elsewhere");
  });
});

describe("signInWithToken", () => {
  it("posts the token as JSON", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ user: "jane" }), { status: 200 }));
    globalThis.fetch = fetchMock;
    await expect(signInWithToken("abc")).resolves.toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/auth/token");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ token: "abc" }));
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  it("returns the server's error code", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "token_rejected", message: "no" }), { status: 401 }));
    await expect(signInWithToken("abc")).resolves.toEqual({ ok: false, code: "token_rejected", message: "no" });
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(signInWithToken("abc")).resolves.toEqual({ ok: false, code: "network" });
  });
});

// A shell left open held the trip to the sign-in page at the browser's prompt.
describe("redirectToSignIn with a shell open", () => {
  it("doesn't stop at the prompt a live shell holds", async () => {
    vi.resetModules();
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, pathname: "/apps", search: "", hash: "" });
    const guard = await import("../unload-guard");
    const auth = await import("../auth");
    auth.setAuthSession({ mode: "oidc", signedIn: true });
    const release = guard.holdUnload({ soft: true });
    try {
      auth.redirectToSignIn("expired");
      expect(assign).toHaveBeenCalledOnce();
      const e = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(e);
      expect(e.defaultPrevented).toBe(false);
    } finally {
      release();
      guard.resumeUnloadGuards();
      sessionStorage.clear();
    }
  });
});
