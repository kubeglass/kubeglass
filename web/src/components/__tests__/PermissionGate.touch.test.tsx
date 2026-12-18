// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// PermissionGate with the real Tooltip: why a control is disabled is
// there for a finger and for a screen reader, not only for a mouse.
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const permission = { allowed: false };

vi.mock("@/hooks/security/usePermissions", () => ({
  usePermissions: () => ({
    can: () => permission.allowed,
    tooltip: () => "Permission denied: delete pods\nNeeds delete on pods in shop, which a RoleBinding to edit there gives.",
    result: () => undefined,
    loading: false,
  }),
}));

import { PermissionGate } from "../PermissionGate";

const onDelete = vi.fn();
const renderGate = () => render(
  <>
    <PermissionGate action="pod:delete" namespace="shop"><button type="button" onClick={onDelete}>Delete</button></PermissionGate>
    <p>Elsewhere</p>
  </>,
);
const bubble = () => screen.getByRole("tooltip", { hidden: true });
const tap = (user: ReturnType<typeof userEvent.setup>, target: Element) => user.pointer({ keys: "[TouchA]", target });

describe("PermissionGate's reason", () => {
  beforeEach(() => {
    permission.allowed = false;
  });

  it("is the refused control's accessible description, for a screen reader on any device", () => {
    renderGate();
    const control = screen.getByRole("button", { name: "Permission denied: delete pods" });
    expect(control).toHaveAttribute("aria-disabled", "true");
    expect(control).toHaveAccessibleDescription(/You don't have permission to delete pods/);
    expect(control).toHaveAccessibleDescription(/Needs delete on pods in shop, which a RoleBinding to edit there gives\./);
  });

  it("shows on a tap, which the wrapper takes since the disabled button gets none", async () => {
    const user = userEvent.setup();
    renderGate();
    const control = screen.getByRole("button", { name: "Permission denied: delete pods" });
    // The button lets its pointer events through to the wrapper.
    expect(control.className).toContain("[&>*]:pointer-events-none");
    await tap(user, control);
    expect(bubble()).toHaveAttribute("data-state", "open");
    expect(bubble()).toHaveTextContent("Needs delete on pods in shop");
    expect(onDelete).not.toHaveBeenCalled();
    await tap(user, screen.getByText("Elsewhere"));
    expect(bubble()).toHaveAttribute("data-state", "closed");
  });

  it("leaves an allowed button's tap to the button", async () => {
    permission.allowed = true;
    const user = userEvent.setup();
    renderGate();
    await tap(user, screen.getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledOnce();
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
  });
});
