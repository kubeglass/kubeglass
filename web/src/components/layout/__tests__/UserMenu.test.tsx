// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@/components/dialogs/ConfirmDialog";
import { ImpersonationBanner } from "@/components/layout/ImpersonationBanner";
import { OPEN_UPDATE_EVENT } from "@/lib/app-events";
import { resetSignInRedirect, setAuthSession } from "@/lib/auth";
import { setLeaveGuard } from "@/lib/leave-guard";
import { holdUnload, resumeUnloadGuards } from "@/lib/unload-guard";

import { UserMenu } from "../UserMenu";

const whoami = vi.hoisted((): { value: Record<string, unknown> } => ({ value: { user: "jane@example.com", groups: ["devs"], authMode: "oidc" } }));

vi.mock("@/hooks/security/usePermissions", () => ({
  useWhoAmI: () => ({ data: whoami.value, isLoading: false }),
}));

const update = vi.hoisted((): { value: { latest: string } | undefined } => ({ value: undefined }));
vi.mock("@/hooks/settings/useUpdates", () => ({ useAvailableUpdate: () => update.value }));

function renderMenu() {
  return render(
    <MemoryRouter>
      <UserMenu open onClose={() => {}} />
      <ConfirmProvider />
    </MemoryRouter>,
  );
}

/** Whether the browser would ask before the page goes. */
function unloadAsks(): boolean {
  const e = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
}

afterEach(() => {
  resetSignInRedirect();
  resumeUnloadGuards();
  setAuthSession(null);
  vi.restoreAllMocks();
  document.querySelectorAll("form").forEach((f) => f.remove());
});

describe("UserMenu sign-out", () => {
  it("signs out of KubeGlass's own session in oidc mode", () => {
    setAuthSession({ mode: "oidc", signedIn: true, csrfToken: "c1" });
    const submit = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
    renderMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));
    expect(submit).toHaveBeenCalledOnce();
    expect(document.querySelector<HTMLFormElement>('form[action="/auth/logout"]')).toBeTruthy();
  });

  // The browser's "Leave site?" held the sign-out, and the session ended under the prompt.
  it("asks in the app about work that isn't saved, then signs out without the browser asking", async () => {
    setAuthSession({ mode: "oidc", signedIn: true, csrfToken: "c1" });
    whoami.value = { user: "jane@example.com", groups: ["devs"], authMode: "oidc" };
    const submit = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
    const release = holdUnload();
    const onDiscard = vi.fn();
    setLeaveGuard("yaml", { page: "pods/shop/web", tab: "yaml", ask: { title: "Discard?", description: "", confirmLabel: "Discard", cancelLabel: "Keep" }, onDiscard });
    try {
      renderMenu();
      fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));
      const dialog = await screen.findByRole("dialog", { name: "Sign out and drop what isn't saved?" });
      expect(submit).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(submit).not.toHaveBeenCalled();
      expect(unloadAsks()).toBe(true);

      fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Sign out" }));
      await waitFor(() => expect(submit).toHaveBeenCalledOnce());
      expect(onDiscard).toHaveBeenCalledOnce();
      expect(unloadAsks()).toBe(false);
    } finally {
      release();
      setLeaveGuard("yaml", null);
    }
  });

  it("leaves sign-out to the proxy when oidc takes bearer tokens only", () => {
    setAuthSession({ mode: "oidc", signedIn: true, browserSignIn: false });
    whoami.value = { user: "jane@example.com", groups: [], authMode: "oidc" };
    const { unmount } = renderMenu();
    expect(screen.queryByRole("menuitem", { name: "Sign out" })).toBeNull();
    unmount();
    whoami.value = { user: "jane@example.com", groups: [], authMode: "oidc", logoutUrl: "https://proxy.example.com/sign_out" };
    renderMenu();
    expect(screen.getByRole("menuitem", { name: "Sign out" })).toBeTruthy();
  });

  it("has no sign-out without a sign-in or a proxy's sign-out URL", () => {
    setAuthSession({ mode: "local", signedIn: true });
    whoami.value = { user: "local-user", groups: [], authMode: "local" };
    renderMenu();
    expect(screen.queryByRole("menuitem", { name: "Sign out" })).toBeNull();
  });
});

describe("UserMenu keys", () => {
  it("shows ? for the shortcut list, the key that opens it", () => {
    renderMenu();
    const item = screen.getByRole("menuitem", { name: /Keyboard shortcuts/ });
    expect(item).toHaveTextContent(/\?$/);
    expect(item.textContent).not.toContain("⌘");
  });
});

describe("UserMenu Act as", () => {
  it("opens the Act As dialog, which stays open after the menu closes", () => {
    setAuthSession({ mode: "local", signedIn: true });
    whoami.value = { user: "local-user", groups: [], authMode: "local" };
    function TopBar() {
      const [open, setOpen] = useState(true);
      return <><UserMenu open={open} onClose={() => setOpen(false)} /><ImpersonationBanner /></>;
    }
    render(<MemoryRouter><TopBar /></MemoryRouter>);
    fireEvent.click(screen.getByRole("menuitem", { name: "Act as…" }));
    expect(screen.queryByRole("menuitem", { name: "Act as…" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Act as another user" })).toBeInTheDocument();
  });
});

describe("UserMenu groups", () => {
  // In an inline-flex chip the name is an anonymous flex item, which
  // text-overflow doesn't reach: "system:authenticated" read
  // "system:authenticate", as if it were another group.
  it("cuts a long group name with an ellipsis, keeping the whole name in its title", () => {
    whoami.value = { user: "jane@example.com", groups: ["system:authenticated"], authMode: "oidc" };
    renderMenu();
    const chip = screen.getByTitle("system:authenticated");
    expect(chip).toHaveClass("truncate", "inline-block");
    expect(chip.className).not.toMatch(/(?:^|\s)(?:inline-)?flex(?:\s|$)/);
  });
});

describe("UserMenu update item", () => {
  afterEach(() => {
    update.value = undefined;
  });

  it("offers the update when a newer release is out, and opens its steps", () => {
    update.value = { latest: "1.1.0" };
    const opened = vi.fn();
    const onClose = vi.fn();
    window.addEventListener(OPEN_UPDATE_EVENT, opened);
    render(<MemoryRouter><UserMenu open onClose={onClose} /></MemoryRouter>);
    fireEvent.click(screen.getByRole("menuitem", { name: "Update to 1.1.0" }));
    expect(opened).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    window.removeEventListener(OPEN_UPDATE_EVENT, opened);
  });

  it("has no update item when this is the newest release", () => {
    render(<MemoryRouter><UserMenu open onClose={() => {}} /></MemoryRouter>);
    expect(screen.queryByRole("menuitem", { name: /^Update to/ })).not.toBeInTheDocument();
  });
});
