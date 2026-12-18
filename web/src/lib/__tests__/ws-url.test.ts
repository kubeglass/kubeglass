// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetSignInRedirect, setAuthSession, signInProblem, takeSignedOut } from "@/lib/auth";
import { getSessionId } from "@/lib/sessionInterceptor";
import { SESSION_CONTEXT_EVENT, WS_CLOSE_CONTEXT_MISMATCH, WS_CLOSE_FORBIDDEN, WS_CLOSE_READ_ONLY, WS_CLOSE_SIGN_IN_REQUIRED, wsRefusal, wsUrl } from "@/lib/ws-url";
import { useAppStore } from "@/stores/appStore";

const query = (url: string) => new URL(url).searchParams;

describe("wsUrl", () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: "colima", contextConfirmed: true, clusterMarks: {}, impersonation: null });
  });
  afterEach(() => {
    useAppStore.setState({ currentContext: "", contextConfirmed: false, clusterMarks: {}, impersonation: null });
  });

  it("carries the tab's session and cluster, which a socket can't send as headers", () => {
    const url = wsUrl("/ws/watch", new URLSearchParams({ resource: "pods" }));
    expect(url.startsWith(`ws://${window.location.host}/ws/watch?`)).toBe(true);
    const q = query(url);
    expect(q.get("resource")).toBe("pods");
    expect(q.get("sid")).toBe(getSessionId());
    expect(q.get("ctx")).toBe("colima");
    expect(q.has("ro")).toBe(false);
    expect(q.has("cluster")).toBe(false);
  });

  it("leaves the cluster to the session until the server has confirmed it", () => {
    useAppStore.setState({ contextConfirmed: false });
    const q = query(wsUrl("/ws/logs"));
    expect(q.get("sid")).toBe(getSessionId());
    expect(q.has("ctx")).toBe(false);
  });

  it("marks a socket to a read-only cluster", () => {
    useAppStore.setState({ clusterMarks: { colima: { readOnly: true } } });
    expect(query(wsUrl("/ws/exec")).get("ro")).toBe("1");
  });

  it("names another cluster as the target and takes its mark, not the tab's", () => {
    useAppStore.setState({ clusterMarks: { lab: { readOnly: true } } });
    const q = query(wsUrl("/ws/exec", new URLSearchParams({ pod: "web" }), { cluster: "lab" }));
    expect(q.get("cluster")).toBe("lab");
    expect(q.get("ctx")).toBe("colima");
    expect(q.get("ro")).toBe("1");
    // The tab's own cluster as the target needs no cluster parameter.
    expect(query(wsUrl("/ws/exec", undefined, { cluster: "colima" })).has("cluster")).toBe(false);
  });

  it("adds Act As", () => {
    useAppStore.setState({ impersonation: { user: "jane", groups: ["dev", "ops"] } });
    const q = query(wsUrl("/ws/watch"));
    expect(q.get("as")).toBe("jane");
    expect(q.getAll("asGroup")).toEqual(["dev", "ops"]);
  });

  it("doesn't change the caller's parameters", () => {
    const params = new URLSearchParams({ resource: "pods" });
    wsUrl("/ws/watch", params);
    expect(params.toString()).toBe("resource=pods");
  });
});

describe("wsRefusal", () => {
  afterEach(() => resetSignInRedirect());

  it("raises the cookie problem for a socket refused for two session cookies, as an API answer does", () => {
    expect(wsRefusal({ code: WS_CLOSE_SIGN_IN_REQUIRED, reason: "sign in required" })).toBeNull();
    expect(signInProblem()).toBeNull();
    expect(wsRefusal({ code: WS_CLOSE_SIGN_IN_REQUIRED, reason: "cookie_conflict" })).toEqual({ kind: "cookieConflict" });
    expect(signInProblem()).toBe("cookie_conflict");
  });

  // A shell in another tab went on running for seconds after a sign-out.
  it("sends the tab to the sign-in page when the server closes a socket because its sign-in ended", () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, pathname: "/resources/pods", search: "", hash: "" });
    setAuthSession({ mode: "token", signedIn: true });
    try {
      expect(wsRefusal({ code: WS_CLOSE_SIGN_IN_REQUIRED, reason: "signed_out" })).toEqual({ kind: "signedOut" });
      expect(assign).toHaveBeenCalledWith("/sign-in?next=%2Fresources%2Fpods");
      expect(takeSignedOut()).toBe("elsewhere");
      resetSignInRedirect();
      expect(wsRefusal({ code: WS_CLOSE_SIGN_IN_REQUIRED, reason: "session_ended" })).toEqual({ kind: "sessionEnded" });
      expect(assign).toHaveBeenLastCalledWith("/sign-in?next=%2Fresources%2Fpods&reason=expired");
    } finally {
      setAuthSession(null);
      vi.restoreAllMocks();
    }
  });

  it("reads a socket refused for another cluster and tells the app which one the session is on", () => {
    const heard = vi.fn();
    const listener = (e: Event) => heard((e as CustomEvent<string>).detail);
    window.addEventListener(SESSION_CONTEXT_EVENT, listener);
    try {
      expect(wsRefusal({ code: WS_CLOSE_CONTEXT_MISMATCH, reason: "context_mismatch: mk" })).toEqual({ kind: "context", cluster: "mk" });
      expect(heard).toHaveBeenCalledWith("mk");
    } finally {
      window.removeEventListener(SESSION_CONTEXT_EVENT, listener);
    }
  });

  // A cut name would be followed as another cluster, or one that doesn't
  // exist; a name may start with a space.
  it("asks over HTTP when the reason doesn't name the cluster, and keeps a name's leading space", async () => {
    const { apiClient } = await import("@/lib/api");
    const get = vi.spyOn(apiClient, "get").mockResolvedValue(undefined);
    const heard = vi.fn();
    const listener = (e: Event) => heard((e as CustomEvent<string>).detail);
    window.addEventListener(SESSION_CONTEXT_EVENT, listener);
    try {
      expect(wsRefusal({ code: WS_CLOSE_CONTEXT_MISMATCH, reason: "context_mismatch" })).toEqual({ kind: "context", cluster: "" });
      expect(get).toHaveBeenCalledWith("/api/v1/cluster/reach");
      expect(heard).not.toHaveBeenCalled();
      get.mockClear();
      expect(wsRefusal({ code: WS_CLOSE_CONTEXT_MISMATCH, reason: "context_mismatch:  lead" })).toEqual({ kind: "context", cluster: " lead" });
      expect(heard).toHaveBeenCalledWith(" lead");
      expect(get).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(SESSION_CONTEXT_EVENT, listener);
      get.mockRestore();
    }
  });

  it("reads a shell refused on a read-only cluster", () => {
    expect(wsRefusal({ code: WS_CLOSE_READ_ONLY, reason: "You marked this cluster read-only" })).toEqual({ kind: "readOnly", message: "You marked this cluster read-only" });
  });

  it("reads a socket refused for Act As or a pasted token, by the error code that starts the reason", () => {
    expect(wsRefusal({ code: WS_CLOSE_FORBIDDEN, reason: "act_as_forbidden: not allowed to act as this identity: \"ops\"" })).toEqual({ kind: "actAs" });
    expect(wsRefusal({ code: WS_CLOSE_FORBIDDEN, reason: "token_other_cluster: the token you signed in with is for another cluster (a, not b)" })).toEqual({ kind: "tokenOtherCluster" });
    expect(wsRefusal({ code: WS_CLOSE_FORBIDDEN, reason: "node_shell_forbidden: a shell on node n1 needs create on nodes/proxy for it" })).toEqual({ kind: "nodeShell" });
    expect(wsRefusal({ code: WS_CLOSE_FORBIDDEN, reason: "node_shell_unread: can't read node shell pod kubeglass-system/kubeglass-node-shell-n1-ab12 to learn its node" })).toEqual({ kind: "nodeShellUnread" });
    expect(wsRefusal({ code: WS_CLOSE_FORBIDDEN, reason: "local_shell_refused: origin" })).toEqual({ kind: "localShell", why: "origin" });
    expect(wsRefusal({ code: WS_CLOSE_FORBIDDEN, reason: "forbidden" })).toBeNull();
  });

  it("is null for other closes", () => {
    expect(wsRefusal({ code: 1000, reason: "" })).toBeNull();
    expect(wsRefusal({ code: 1006, reason: "" })).toBeNull();
  });
});
