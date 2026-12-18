// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The button labeled Actions held only the extensions file's actions,
 * beside the More actions menu with Scale, Restart and Delete.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/useExtensions", () => ({ useExtensions: () => ({ data: {} }) }));
vi.mock("@/hooks/kube-query", () => ({ useClusterInfo: () => ({ data: undefined }) }));
const shown = vi.hoisted(() => ({ actions: [] as unknown[] }));
const ACTIONS = [{ name: "Grafana dashboard", kinds: ["Deployment"], url: "https://grafana.example/d" }, { name: "Tail logs with stern", kinds: ["Deployment"], command: "stern web" }];
vi.mock("@/lib/extensions", async (orig) => ({
  ...(await orig<object>()),
  actionsFor: () => shown.actions,
}));

import { currentRegistry } from "@/kinds/registry";

import { ExtensionActionsMenu } from "../ExtensionActionsMenu";

describe("ExtensionActionsMenu", () => {
  beforeEach(() => { shown.actions = ACTIONS; });

  it("names the menu of the extensions file's actions after them, not the built-in actions", () => {
    render(<ExtensionActionsMenu kind={currentRegistry().resolve("deployments")!} obj={{ metadata: { name: "web", namespace: "shop" } }} />);
    expect(screen.getByRole("button", { name: "Extensions" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Actions" })).toBeNull();
  });

  // Disabled, Tab passed over it and a tap showed nothing, beside header actions that take both.
  it("keeps an off action, and an off menu, in the tab order, saying why on a tap", () => {
    const why = "Deployment web no longer exists.";
    const kind = currentRegistry().resolve("deployments")!;
    const obj = { metadata: { name: "web", namespace: "shop" } };
    shown.actions = [ACTIONS[0]];
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { unmount } = render(<ExtensionActionsMenu kind={kind} obj={obj} unavailable={why} />);
    for (const name of ["Grafana dashboard"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeEnabled();
      expect(button).toHaveAttribute("aria-disabled", "true");
      expect(button).toHaveAccessibleDescription(why);
      fireEvent.click(button);
      expect(open).not.toHaveBeenCalled();
      const bubble = document.getElementById(button.getAttribute("aria-describedby")!)!;
      fireEvent.pointerUp(button, { pointerType: "touch" });
      expect(bubble).toHaveAttribute("data-state", "open");
    }
    unmount();
    shown.actions = ACTIONS;
    render(<ExtensionActionsMenu kind={kind} obj={obj} unavailable={why} />);
    const menu = screen.getByRole("button", { name: "Extensions" });
    expect(menu).toHaveAttribute("aria-disabled", "true");
    expect(menu).toHaveAccessibleDescription(why);
    fireEvent.click(menu);
    expect(screen.queryByRole("menu")).toBeNull();
    open.mockRestore();
  });
});
