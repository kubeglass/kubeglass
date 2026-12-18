// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type AuthSession, reportSignInProblem, setAuthSession } from "@/lib/auth";
import { useClusterSetup } from "@/lib/cluster-setup";

const reach = vi.hoisted(() => vi.fn(() => ({ reach: "noServer", health: undefined, retry: () => {}, retrying: false })));
vi.mock("@/hooks/cluster/useHealthCheck", () => ({ useServerReach: reach, useConnectionMonitor: () => {} }));
// The app has state of its own, which a sign-in problem mustn't lose.
vi.mock("@/App", async () => {
  const { useState } = await import("react");
  return {
    default: function App() {
      const [clicks, setClicks] = useState(0);
      return <><p>the app</p><button type="button" onClick={() => setClicks(clicks + 1)}>clicked {clicks}</button></>;
    },
  };
});
vi.mock("@/lib/demo", () => ({ launchDemoWorkspace: vi.fn() }));

import { Root } from "../Root";

function renderAt(path: string) {
  window.history.replaceState(null, "", path);
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Root />
    </MemoryRouter>,
  );
}

const setupInfo = { reason: "There is no kubeconfig file yet.", kubeconfigPath: "/home/me/.kube/config", contexts: [] };

beforeEach(() => {
  reach.mockClear();
  useClusterSetup.setState({ info: null, checked: true, serverAnswered: false });
});

afterEach(() => {
  setAuthSession(null);
  useClusterSetup.setState({ info: null, checked: false, serverAnswered: false });
  window.history.replaceState(null, "", "/");
});

describe("Root", () => {
  // Add cluster › SSO: the identity provider's tab, with nothing of the app or its checks.
  it.each([
    ["/connect/sso-done?result=ok", "Signed in", /Go back to the KubeGlass tab where you started/],
    ["/connect/sso-done?result=failed&error=access_denied&detail=user%20denied%20consent.", "Sign-in failed", /an error: access_denied: user denied consent\. Close this tab/],
    ["/connect/sso-done?result=failed", "Sign-in failed", /answered with an error and gave no reason\. Close this tab/],
    ["/connect/sso-done?result=expired", "This sign-in expired or was already used", /expired or was already used\. Start a new SSO connection/],
    ["/connect/sso-done", "This sign-in can't be used", /has no code or state/],
  ])("tells the identity provider's tab at %s how the sign-in went", (path, heading, text) => {
    useClusterSetup.setState({ info: setupInfo });
    renderAt(path);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(heading);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText("the app")).toBeNull();
    expect(reach).not.toHaveBeenCalled();
    expect(document.title).toBe(`${heading} - KubeGlass`);
  });

  it.each<AuthSession>([
    { mode: "oidc", provider: "Dex", signedIn: false },
    { mode: "token", signedIn: false },
  ])("shows a signed-out visitor in $mode mode the sign-in page, not the first-run or unreachable screen", (session) => {
    setAuthSession(session);
    useClusterSetup.setState({ info: setupInfo });
    renderAt("/sign-in?next=%2Fapps");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Sign in to KubeGlass");
    expect(screen.queryByText("KubeGlass can't reach its server")).toBeNull();
    expect(screen.queryByText("Connect a Kubernetes cluster")).toBeNull();
    // The sign-in page starts no connection checks.
    expect(reach).not.toHaveBeenCalled();
  });

  it("shows the sign-in advice over the app when signing in again wouldn't help, keeping the app inert behind it", () => {
    setAuthSession({ mode: "oidc", provider: "Dex", signedIn: true, user: "jane" });
    reach.mockReturnValue({ reach: "ok", health: undefined, retry: () => {}, retrying: false });
    renderAt("/resources/pods?ns=shop");
    fireEvent.click(screen.getByRole("button", { name: "clicked 0" }));
    act(() => reportSignInProblem("cookie_conflict"));

    const dialog = screen.getByRole("dialog", { name: "Sign in to KubeGlass" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(within(dialog).getByRole("alert")).toHaveTextContent("more than one sign-in cookie");
    // Signing in from here comes back to the page.
    const signIn = within(dialog).getByRole("link", { name: "Sign in with Dex" });
    expect(signIn.getAttribute("href")).toBe("/auth/login?next=%2Fresources%2Fpods%3Fns%3Dshop");
    expect(dialog.contains(document.activeElement)).toBe(true);
    // The app is still there with its state, inert and hidden behind the dialog.
    const app = screen.getByText("the app", { selector: "p" }).closest("body > *");
    expect(app).toHaveAttribute("inert");
    expect(app).toHaveAttribute("aria-hidden", "true");
    expect(app?.textContent).toContain("clicked 1");

    act(() => reportSignInProblem(null));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(app).not.toHaveAttribute("inert");
    expect(app).not.toHaveAttribute("aria-hidden");
    expect(screen.getByRole("button", { name: "clicked 1" })).toBeInTheDocument();
    reach.mockReturnValue({ reach: "noServer", health: undefined, retry: () => {}, retrying: false });
  });

  // Clusters › Add cluster opened over setup mode, whose API answers every
  // way there with 503: the setup screen has the ways that work.
  it("shows the setup screen at Clusters › Add cluster while the server waits for a cluster", () => {
    useClusterSetup.setState({ info: setupInfo });
    renderAt("/clusters?tab=add");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Connect a Kubernetes cluster");
    expect(screen.queryByText("the app")).toBeNull();
  });

  it("shows a signed-in person the unreachable screen when the server never answered", () => {
    setAuthSession({ mode: "oidc", signedIn: true, user: "jane" });
    renderAt("/apps");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("KubeGlass can't reach its server");
  });

  it("starts the app in modes without sign-in", () => {
    setAuthSession({ mode: "local", signedIn: true });
    reach.mockReturnValueOnce({ reach: "ok", health: undefined, retry: () => {}, retrying: false });
    renderAt("/apps");
    expect(screen.getByText("the app")).toBeInTheDocument();
  });
});
