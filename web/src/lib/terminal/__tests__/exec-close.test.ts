// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it } from "vitest";

import { setAuthSession } from "@/lib/auth";

import {
  CLOSE_CLUSTER_GONE,
  CLOSE_EXEC_FAILED,
  CLOSE_NO_SHELL,
  CLOSE_SIGN_IN_REQUIRED,
  closeOutcome,
  type ExecRefusal,
  forbiddenMessage,
  isExecRefusal,
  isNoShell,
  noticeText,
  refusalView,
} from "../exec-close";

describe("exec socket closes", () => {
  it("tries again only after a dropped connection", () => {
    expect(closeOutcome(1006, true, null)).toBe("retry");
    expect(closeOutcome(1006, false, null)).toBe("retry");
    // An image without a shell, whatever the code after the no_shell error.
    expect(closeOutcome(CLOSE_NO_SHELL, true, null)).toBe("noShell");
    expect(closeOutcome(1006, true, "noShell")).toBe("noShell");
    // The exec failed; the message before said why.
    expect(closeOutcome(CLOSE_EXEC_FAILED, true, null)).toBe("failed");
    // The shell exited.
    expect(closeOutcome(1000, true, null)).toBe("ended");
    expect(closeOutcome(1001, true, null)).toBe("ended");
  });

  it("tells two session cookies from a sign-in that ended, by the reason", () => {
    expect(closeOutcome(CLOSE_SIGN_IN_REQUIRED, false, null, "sign in required")).toBe("signIn");
    expect(closeOutcome(CLOSE_SIGN_IN_REQUIRED, false, null)).toBe("signIn");
    expect(closeOutcome(CLOSE_SIGN_IN_REQUIRED, false, null, "cookie_conflict")).toBe("cookieConflict");
    // The server closes an open shell so when the person signs out (in another tab).
    expect(closeOutcome(CLOSE_SIGN_IN_REQUIRED, true, null, "signed_out")).toBe("signedOut");
    expect(closeOutcome(CLOSE_SIGN_IN_REQUIRED, true, null, "session_ended")).toBe("signIn");
  });

  // The server refuses a socket for a cluster that isn't in the kubeconfig
  // any more with 4404; the tab says so, not that a pod is gone, and
  // doesn't try again.
  it("says the cluster is gone for a socket refused with 4404", () => {
    expect(CLOSE_CLUSTER_GONE).toBe(4404);
    expect(closeOutcome(CLOSE_CLUSTER_GONE, false, null)).toBe("clusterGone");
    expect(closeOutcome(CLOSE_CLUSTER_GONE, true, null)).toBe("clusterGone");
  });

  // The cluster refused the exec and the error before the close said why:
  // the tab shows that, whatever the close, and doesn't try again.
  it("keeps the refusal the server explained, and asks for a sign-in after 4401", () => {
    expect(closeOutcome(CLOSE_EXEC_FAILED, true, "refused")).toBe("refused");
    expect(closeOutcome(1006, true, "refused")).toBe("refused");
    expect(CLOSE_SIGN_IN_REQUIRED).toBe(4401);
    expect(closeOutcome(CLOSE_SIGN_IN_REQUIRED, true, null)).toBe("signIn");
    expect(closeOutcome(CLOSE_SIGN_IN_REQUIRED, false, null)).toBe("signIn");
  });

  it("reads the server's refusals, and nothing else as one", () => {
    expect(isExecRefusal({ code: "pod_not_found", message: "the pod doesn't exist any more" })).toBe(true);
    expect(isExecRefusal({ code: "forbidden", verb: "create", resource: "pods/exec" })).toBe(true);
    expect(isExecRefusal({ code: "no_shell" })).toBe(false);
    // The tab's own, never the server's.
    expect(isExecRefusal({ code: "sign_in_required" })).toBe(false);
    expect(isExecRefusal('Exec stream error: pods "web-1" not found')).toBe(false);
    expect(isExecRefusal(null)).toBe(false);
  });

  it("reads the server's no_shell error", () => {
    expect(isNoShell({ code: "no_shell", shell: "", container: "app", message: "…" })).toBe(true);
    expect(isNoShell("OCI runtime exec failed")).toBe(false);
    expect(isNoShell({ code: "other" })).toBe(false);
  });

  it("says why a shell was refused: Act As, a token for another cluster, or no pods/exec", () => {
    expect(forbiddenMessage({ kind: "actAs" }, "ops")).toEqual({
      text: "You may not act as ops on this cluster.",
      hint: "Press Stop impersonating at the top of the page, or ask your cluster admin for the impersonate permission.",
    });
    expect(forbiddenMessage({ kind: "tokenOtherCluster" }, "").text).toBe("You signed in with a token for another cluster, and it only works there.");
    expect(forbiddenMessage(null, "")).toEqual({ text: "Access denied.", hint: "You don't have the pods/exec permission. Ask your cluster admin for it." });
    expect(forbiddenMessage({ kind: "nodeShell" }, "")).toEqual({
      text: "A shell on this node needs permission to create nodes/proxy on it.",
      hint: "Ask your cluster admin for it, or open a shell in a pod instead.",
    });
    expect(forbiddenMessage({ kind: "nodeShellUnread" }, "")).toEqual({
      text: "KubeGlass can't read this node shell's pod as you, so it can't check that you may have a shell on its node.",
      hint: "Ask your cluster admin for permission to get pods in the node shell namespace, or open a shell in a pod instead.",
    });
  });
});

describe("refused shells", () => {
  afterEach(() => setAuthSession(null));
  const where = { namespace: "shop", pod: "web-1", container: "app" };
  const view = (refusal: ExecRefusal, mode = "local", actingAs?: string) => refusalView(refusal, { ...where, actingAs }, mode);

  it("says the pod is gone, and where its replacement would be", () => {
    expect(view({ code: "pod_not_found", detail: 'pods "web-1" not found' })).toEqual({
      title: "web-1 doesn't exist any more",
      body: "The pod was deleted, or replaced by one with another name, as a Deployment's pods are. Its replacement, if it has one, is among the pods in shop.",
      detail: 'pods "web-1" not found',
      steps: ["pods", "tryAgain"],
    });
  });

  it("offers the default container for one the pod doesn't have", () => {
    const v = view({ code: "container_not_found", container: "debugger-1", detail: "container debugger-1 is not valid for pod web-1" });
    expect(v.title).toBe("web-1 has no container named debugger-1");
    expect(v.steps).toEqual(["defaultContainer"]);
  });

  it("offers the logs for a container that isn't running, and another debug container for one that exited", () => {
    const stopped = view({ code: "container_not_running", container: "app", detail: 'container not found ("app")' });
    expect(stopped.title).toBe("app isn't running");
    expect(stopped.steps).toEqual(["logs", "tryAgain"]);
    const exited = view({ code: "container_not_running", container: "debugger-1", target: "app" });
    expect(exited.title).toBe("The debug container debugger-1 has exited");
    expect(exited.body).toBe("A debug container doesn't start again once it exits. Start another one to debug app, or read what debugger-1 wrote in its logs.");
    expect(exited.steps).toEqual(["newDebugger", "logs"]);
  });

  it("points a container that never started to the pod's events, which say why: it has no logs", () => {
    const pending = refusalView({ code: "container_not_running", container: "app" }, { ...where, neverStarted: true }, "local");
    expect(pending.title).toBe("app hasn't started");
    expect(pending.body).toMatch(/events say why/);
    expect(pending.steps).toEqual(["events", "tryAgain"]);
  });

  it("names the permission RBAC refused, and whom the user acts as", () => {
    const refusal: ExecRefusal = { code: "forbidden", verb: "create", resource: "pods/exec", detail: 'pods "web-1" is forbidden: User "dev" cannot create resource "pods/exec"' };
    expect(view(refusal)).toMatchObject({
      title: "You may not open a shell in web-1",
      body: "A shell needs permission to create pods/exec in shop, and your Kubernetes user doesn't have it. Ask your cluster admin for it.",
      steps: ["tryAgain"],
    });
    expect(view(refusal, "local", "system:serviceaccount:shop:viewer").body).toBe("A shell needs permission to create pods/exec in shop, and system:serviceaccount:shop:viewer, whom you act as, doesn't have it.");
    // A refusal that didn't say which permission.
    expect(view({ code: "forbidden" }).body).toBe("You don't have the pods/exec permission. Ask your cluster admin for it.");
  });

  // Signing in again helps only where KubeGlass signs people in and the
  // sign-in is what failed.
  it("offers to sign in again only for an ended session or a pasted token the cluster refused", () => {
    expect(view({ code: "sign_in_required" }, "oidc")).toMatchObject({ title: "Your session ended", steps: ["signIn"] });
    expect(view({ code: "signed_out" }, "token")).toMatchObject({ title: "You signed out", body: "You signed out in another tab, which ended this shell. Sign in again to open it.", steps: ["signIn"] });
    expect(view({ code: "unauthorized", detail: "Unauthorized" }, "token")).toMatchObject({ title: "The cluster no longer accepts your token", steps: ["signIn"] });
    // The kubeconfig's credentials, in #221's words; "Unauthorized" says nothing more.
    expect(view({ code: "unauthorized", detail: "Unauthorized" }, "local")).toEqual({
      title: "Credentials refused",
      body: "The cluster refused the kubeconfig's credentials. If they expired, renew them with the tool that made them (a cloud provider's login command, for example), then try again.",
      steps: ["tryAgain"],
    });
    for (const mode of ["oidc", "impersonation"]) {
      expect(view({ code: "unauthorized" }, mode)).toMatchObject({ body: "The cluster refused the credentials KubeGlass uses for it. Whoever runs KubeGlass can check them.", steps: ["tryAgain"] });
    }
  });

  it("reads the auth mode from the server's session", () => {
    setAuthSession({ mode: "token", signedIn: true });
    expect(refusalView({ code: "unauthorized" }, where).steps).toEqual(["signIn"]);
    setAuthSession(null);
    expect(refusalView({ code: "unauthorized" }, where).steps).toEqual(["tryAgain"]);
  });

  it("says the credential plugin failed, in #219's words, with what it said", () => {
    expect(view({ code: "credentials_failed", detail: "exec: executable aws failed with exit code 255" })).toEqual({
      title: "The credential plugin failed",
      body: "The kubeconfig's credential plugin failed, so KubeGlass has no credentials for this cluster. If its login expired, sign in again with that tool.",
      detail: "exec: executable aws failed with exit code 255",
      steps: ["tryAgain"],
    });
  });

  it("says which of the cluster and the node didn't answer", () => {
    expect(view({ code: "api_unreachable", detail: "dial tcp 10.0.0.1:6443: connect: connection refused" })).toMatchObject({ title: "The cluster didn't answer", detail: "dial tcp 10.0.0.1:6443: connect: connection refused", steps: ["tryAgain"] });
    expect(view({ code: "node_unreachable" })).toMatchObject({ title: "The pod's node didn't answer", steps: ["tryAgain"] });
  });

  it("gives the cluster's own words for a refusal it has no name for", () => {
    expect(view({ code: "exec_refused", detail: 'admission webhook "no-exec.example.com" denied the request' })).toEqual({
      title: "The cluster refused the shell",
      body: 'The server said: admission webhook "no-exec.example.com" denied the request',
      steps: ["tryAgain"],
    });
  });
});

describe("noticeText", () => {
  it("words the server's warnings and errors from their codes", () => {
    expect(noticeText({ code: "lifetime_close", seconds: 300, limitSeconds: 28_800 })?.text).toBe("This shell closes in 5m: a shell in a pod stays open for 8h at most.");
    expect(noticeText({ code: "lifetime_ended", limitSeconds: 28_800 })?.text).toBe("Closed: a shell in a pod stays open for 8h at most.");
    expect(noticeText({ code: "credentials_refused" })?.text).toBe("Closed: the cluster no longer accepts the credentials this shell uses.");
    expect(noticeText({ code: "exec_revoked" })?.text).toBe("Closed: the pods/exec permission for this pod was taken away.");
    expect(noticeText({ code: "exec_failed", detail: "x509: certificate signed by unknown authority" })).toEqual({ text: "Couldn't start the shell.", hint: "x509: certificate signed by unknown authority" });
  });

  it("is undefined for text and for codes it doesn't know, which the tab shows as the server wrote them", () => {
    expect(noticeText("Warning: session will close in 6m0s due to inactivity")).toBeUndefined();
    expect(noticeText({ code: "no_shell" })).toBeUndefined();
    expect(noticeText(null)).toBeUndefined();
  });
});
