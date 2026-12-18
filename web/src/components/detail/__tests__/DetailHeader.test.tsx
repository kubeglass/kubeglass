// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RotateCcw, TerminalSquare, Trash2 } from "lucide-react";
import { describe, expect, it, vi } from "vitest";

const perms = vi.hoisted(() => ({ denied: new Set<string>(), readOnly: new Set<string>(), loading: false, answered: true }));
vi.mock("@/hooks/security/usePermissions", () => ({
  usePermissions: () => ({
    can: (a: string) => !perms.denied.has(a),
    result: (a: string) => (perms.readOnly.has(a) ? { allowed: false, readOnly: true }
      : perms.denied.has(a) && perms.answered ? { verb: "delete", resource: "deployments", group: "apps", namespace: "shop", allowed: false }
        : undefined),
    tooltip: () => undefined,
    loading: perms.loading,
  }),
}));

import { type DetailAction, DetailHeader } from "../DetailHeader";

const run = vi.fn();
const actions: DetailAction[] = [
  { id: "shell", label: "Open a shell", icon: TerminalSquare, run, key: "s", pinned: true },
  { id: "restart", label: "Restart", icon: RotateCcw, run, key: "r", permission: "deployment:restart" },
  { id: "delete", label: "Delete", icon: Trash2, run, key: "ctrl+d", permission: "deployment:delete", danger: true },
];

describe("DetailHeader", () => {
  it("says each action's key and has no primary button", () => {
    const { container } = render(<DetailHeader kindLabel="Deployment" name="api" namespace="shop" actions={actions} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("api");
    expect(screen.getByRole("button", { name: "Open a shell" })).toHaveAttribute("aria-keyshortcuts", "S");
    expect(screen.getByRole("button", { name: "Restart" })).toHaveAttribute("aria-keyshortcuts", "R");
    expect(screen.getByRole("button", { name: "Delete" })).toHaveAttribute("aria-keyshortcuts", "Control+D");
    expect(container.querySelector(".kg-btn-primary")).toBeNull();
    // The tooltips show the keys. They are drawn in the body, over the page.
    expect([...document.querySelectorAll("[role=tooltip] kbd")].map((k) => k.textContent)).toEqual(["s", "r", "Ctrl+D"]);
  });

  // Disabled, Tab passed over it and a tap on a phone showed nothing.
  it("keeps an off action in the tab order, says why on a tap, and does nothing when pressed", async () => {
    run.mockReset();
    const why = "No container in this pod is running (Init:CrashLoopBackOff).";
    render(<DetailHeader kindLabel="Pod" name="badinit" namespace="shop" actions={[{ ...actions[0]!, unavailable: why }]} />);
    const shell = screen.getByRole("button", { name: "Open a shell" });
    expect(shell).toBeEnabled();
    expect(shell).toHaveAttribute("aria-disabled", "true");
    expect(shell).toHaveAccessibleDescription(why);
    // Tab reaches it, and Enter, Space and a click on it do nothing.
    const user = userEvent.setup();
    for (let i = 0; i < 10 && document.activeElement !== shell; i++) await user.tab();
    expect(shell).toHaveFocus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    await user.click(shell);
    expect(run).not.toHaveBeenCalled();
    const bubble = document.getElementById(shell.getAttribute("aria-describedby")!)!;
    expect(bubble).toHaveTextContent(why);
    fireEvent.pointerUp(shell, { pointerType: "touch" });
    expect(bubble).toHaveAttribute("data-state", "open");
  });

  it("folds the actions that aren't pinned into a menu that shows their keys, and on a phone's Logs tab all of them", () => {
    const { rerender } = render(<DetailHeader kindLabel="Deployment" name="api" namespace="shop" actions={actions} />);
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    let menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Restartr", "DeleteCtrl+D"]);
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));

    rerender(<DetailHeader kindLabel="Deployment" name="api" namespace="shop" actions={actions} compact meta={<span>meta</span>} />);
    expect(screen.queryByText("meta")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(3);
  });

  // On a phone the menu is the only place these actions are: a refused one said nothing when tapped.
  it("leaves out what read-only mode doesn't allow and says under a refused action why RBAC refuses it", () => {
    perms.readOnly.add("deployment:restart");
    perms.denied.add("deployment:delete");
    render(<DetailHeader kindLabel="Deployment" name="api" namespace="shop" actions={actions} />);
    expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    const remove = within(screen.getByRole("menu")).getByRole("menuitem", { name: /Delete/ });
    expect(remove).toHaveAttribute("aria-disabled", "true");
    expect(remove).toHaveAccessibleDescription("Needs permission to delete deployments.apps in shop");
    fireEvent.click(remove);
    expect(run).not.toHaveBeenCalled();
    perms.readOnly.clear();
    perms.denied.clear();
  });

  it("says a refused action is being checked, or couldn't be, when there is no answer to quote", () => {
    perms.denied.add("deployment:delete");
    perms.answered = false;
    perms.loading = true;
    const { rerender } = render(<DetailHeader kindLabel="Deployment" name="api" namespace="shop" actions={actions} />);
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.getByRole("menuitem", { name: /Delete/ })).toHaveAccessibleDescription("Checking whether you may do this…");
    perms.loading = false;
    rerender(<DetailHeader kindLabel="Deployment" name="api" namespace="shop" actions={[...actions]} />);
    expect(screen.getByRole("menuitem", { name: /Delete/ })).toHaveAccessibleDescription("KubeGlass couldn't ask the API server whether you may do this.");
    perms.denied.clear();
    perms.answered = true;
  });
});
