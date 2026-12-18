// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Esc on a tooltip shown by keyboard focus inside a dialog hid the tooltip
 * and closed the dialog, with its edits, in one press.
 */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmDialog } from "@/components/dialogs/ConfirmDialog";
import { Dialog } from "@/components/ui/Dialog";
import { Tooltip } from "@/components/ui/Tooltip";

vi.mock("@/components/dialogs/GuardNotices", () => ({ useGuard: () => ({ notices: [] }), GuardNotices: () => null }));

beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
afterEach(() => { vi.useRealTimers(); });

describe("Esc in a dialog", () => {
  it("closes a tooltip first, and the dialog with the next press", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="Edit project">
        <input aria-label="Name" />
        <Tooltip content="Why this is so"><button type="button">Remove project</button></Tooltip>
      </Dialog>,
    );
    screen.getByLabelText("Name").focus();
    await user.tab();
    expect(document.querySelector("[role=tooltip][data-state=open]")).not.toBeNull();
    await user.keyboard("{Escape}");
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(document.querySelector("[role=tooltip][data-state=open]")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("leaves a confirmation open when something in it took the press", async () => {
    const onClose = vi.fn();
    render(<ConfirmDialog open onClose={onClose} onConfirm={() => {}} title="Delete web?" />);
    await act(async () => { vi.advanceTimersByTime(20); });
    const press = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    press.preventDefault();
    window.dispatchEvent(press);
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(onClose).not.toHaveBeenCalled();
  });
});
