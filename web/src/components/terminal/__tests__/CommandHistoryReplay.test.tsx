// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A history entry ran at a click, with a newline, and its row cut off what
 * didn't fit: a long entry's tail ran unseen. It is typed at the prompt
 * instead, for the user to read and run with Enter, and shown whole.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { terminalInputCallbacks, useTerminalStore } from "@/stores/terminalStore";
import type { TerminalSession } from "@/types/terminal";

import { CommandHistory } from "../CommandHistory";
import { TerminalQuickActions } from "../TerminalQuickActions";

const long = `kubectl get pods -n shop${" ".repeat(40)}; echo the rest`;
const session = { id: "s1", label: "web-1", namespace: "shop", pod: "web-1", clusterContext: "colima", type: "pod-exec", createdAt: 0, fontSize: 12 } as TerminalSession;
const typed = vi.fn();

beforeEach(() => {
  typed.mockReset();
  terminalInputCallbacks.s1 = typed;
  useTerminalStore.setState({ commandHistory: { s1: [long] } });
});

describe("replaying a command from the history", () => {
  it("types it at the prompt without Enter, from the history panel, and shows it whole", () => {
    render(<CommandHistory sessionId="s1" visible onClose={() => {}} embedded />);
    const entry = screen.getByText((_, el) => el?.tagName === "SPAN" && el.textContent === long);
    expect(entry).not.toHaveClass("truncate");
    expect(entry).toHaveClass("whitespace-pre-wrap");
    fireEvent.click(entry);
    expect(typed).toHaveBeenCalledWith(long);
  });

  it("does the same from a tab's menu", () => {
    render(<TerminalQuickActions session={session} onClose={() => {}} onRename={() => {}} onDuplicate={() => {}} onUpdateSession={() => {}} onSetLayout={() => {}} />);
    fireEvent.click(screen.getByRole("menuitem", { name: /Command history/ }));
    const entry = screen.getByText((_, el) => el?.tagName === "SPAN" && el.textContent === long);
    expect(entry).not.toHaveClass("truncate");
    fireEvent.click(entry);
    expect(typed).toHaveBeenCalledWith(long);
  });
});
