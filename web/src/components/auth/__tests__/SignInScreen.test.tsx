// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import type { AuthSession } from "@/lib/auth";

import { SignInScreen } from "../SignInScreen";

function renderAt(url: string, session: AuthSession) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <SignInScreen session={session} />
    </MemoryRouter>,
  );
}

const oidc: AuthSession = { mode: "oidc", provider: "Dex", signedIn: false };
const token: AuthSession = { mode: "token", signedIn: false };

beforeEach(() => sessionStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("SignInScreen in oidc mode", () => {
  it("has one button that signs in with the provider and returns to the page", async () => {
    const { container } = renderAt("/sign-in?next=%2Fresources%2Fpods", oidc);
    const link = screen.getByRole("link", { name: "Sign in with Dex" });
    expect(link.getAttribute("href")).toBe("/auth/login?next=%2Fresources%2Fpods");
    expect(screen.getByRole("heading", { level: 1, name: "Sign in to KubeGlass" })).toBeTruthy();
    expect(document.title).toBe("Sign in - KubeGlass");
    expect(await axe(container)).toHaveNoViolations();
  });

  it("won't return to another site", () => {
    renderAt("/sign-in?next=%2F%2Fevil.example.com", oidc);
    expect(screen.getByRole("link", { name: "Sign in with Dex" }).getAttribute("href")).toBe("/auth/login?next=%2F");
  });

  it("explains what went wrong", () => {
    renderAt("/sign-in?error=denied", oidc);
    expect(screen.getByRole("alert").textContent).toContain("Dex didn't sign you in");
  });

  it("says when the browser sent more than one session cookie", () => {
    renderAt("/sign-in", { ...oidc, cookieConflict: true });
    expect(screen.getByRole("alert").textContent).toContain("more than one sign-in cookie");
  });

  it("forgets the last trip here when it finds the browser signed out, so a real sign-in isn't taken for a loop", () => {
    sessionStorage.setItem("kubeglass-sign-in-redirect", String(Date.now()));
    const { unmount } = render(
      <MemoryRouter initialEntries={["/apps"]}>
        <SignInScreen session={{ ...oidc, signedIn: true }} problem="sign_in_loop" />
      </MemoryRouter>,
    );
    expect(sessionStorage.getItem("kubeglass-sign-in-redirect")).not.toBeNull();
    unmount();
    renderAt("/sign-in?next=%2Fapps", oidc);
    expect(sessionStorage.getItem("kubeglass-sign-in-redirect")).toBeNull();
  });

  it("says when signing in keeps coming back here", () => {
    render(
      <MemoryRouter initialEntries={["/apps"]}>
        <SignInScreen session={{ ...oidc, signedIn: true }} problem="sign_in_loop" />
      </MemoryRouter>,
    );
    expect(screen.getByRole("alert").textContent).toContain("the sign-in page would only send you back here");
  });

  it("explains an error it doesn't know without echoing it", () => {
    renderAt("/sign-in?error=%3Cscript%3E", oidc);
    expect(screen.getByRole("alert").textContent).toBe("Signing in didn't work. Try again.");
  });

  it("says why the session ended, and that the person signed out", () => {
    const { unmount } = renderAt("/sign-in?reason=expired", oidc);
    expect(screen.getByRole("status").textContent).toContain("Your session ended");
    unmount();
    sessionStorage.setItem("kubeglass-signed-out", `here:${Date.now()}`);
    const again = renderAt("/sign-in", oidc);
    expect(screen.getByRole("status").textContent).toBe("You signed out.");
    again.unmount();
    // Another tab signed out, and the server closed this one's sockets.
    sessionStorage.setItem("kubeglass-signed-out", `elsewhere:${Date.now()}`);
    renderAt("/sign-in", oidc);
    expect(screen.getByRole("status").textContent).toBe("You signed out in another tab.");
  });

  it("names a generic provider when the server gave none", () => {
    renderAt("/sign-in", { mode: "oidc", signedIn: false });
    expect(screen.getByRole("link", { name: "Sign in with your identity provider" })).toBeTruthy();
  });
});

describe("SignInScreen in oidc mode without browser sign-in", () => {
  it("says sign-in isn't set up and offers nothing to click", async () => {
    const { container } = renderAt("/sign-in?next=%2Fapps", { mode: "oidc", signedIn: false, browserSignIn: false });
    expect(screen.getByRole("status").textContent).toContain("Sign-in isn't set up on this server.");
    expect(screen.getByRole("status").textContent).toContain("oidc_redirect_url");
    expect(screen.queryByRole("link", { name: /Sign in with/ })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText(/Use your/)).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe("SignInScreen in token mode", () => {
  it("signs in with a pasted token and goes back to the page", async () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ user: "jane" }), { status: 200 }));
    globalThis.fetch = fetchMock;

    const { container } = renderAt("/sign-in?next=%2Fapps", token);
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "  eyJhbGc.payload.sig\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith("/apps"));
    expect(JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string)).toEqual({ token: "  eyJhbGc.payload.sig\n" });
  });

  it("signs in with Enter in the token field, which doesn't add a line", async () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ user: "jane" }), { status: 200 }));
    globalThis.fetch = fetchMock;
    renderAt("/sign-in?next=%2Fapps", token);
    const field = screen.getByLabelText("Token");
    fireEvent.change(field, { target: { value: "eyJhbGc.payload.sig" } });
    expect(fireEvent.keyDown(field, { key: "Enter" })).toBe(false);
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/apps"));
    expect(JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string)).toEqual({ token: "eyJhbGc.payload.sig" });
  });

  it("shows why the cluster refused the token, and keeps it in the field", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "token_rejected" }), { status: 401 }));
    renderAt("/sign-in", token);
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "expired-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("doesn't accept this token");
    expect(screen.getByLabelText<HTMLTextAreaElement>("Token").value).toBe("expired-token");
    expect(screen.getByLabelText("Token").getAttribute("aria-invalid")).toBe("true");
  });

  it("asks for a token before sending anything", () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock;
    renderAt("/sign-in", token);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByRole("alert").textContent).toBe("Paste a token first.");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
