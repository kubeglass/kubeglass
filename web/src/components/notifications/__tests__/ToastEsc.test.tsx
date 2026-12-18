// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Esc with the focus in the toasts (Alt+T) is theirs: Sonner folds them
 * away. The dialog under them, whose Esc listens on the window, closed too.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/cluster/useProblems", async (orig) => ({
  ...(await orig<object>()),
  useProblems: () => ({ data: { data: [] }, isLoading: false, error: null, refetch: vi.fn() }),
  useClustersProblems: () => ({ data: [] }),
}));

import { KeyboardShortcuts } from "@/components/dialogs/KeyboardShortcuts";
import { ProblemInbox } from "@/components/notifications/ProblemInbox";
import { Dialog } from "@/components/ui/Dialog";
import { useAppStore } from "@/stores/appStore";

import { KubeToaster } from "../Toast";

/** Toasts as Sonner draws them, with the focus on one. */
function Toasts() {
  return <ol data-sonner-toaster=""><li><button>Forwarding localhost:8080 to web-1:80</button></li></ol>;
}

afterEach(() => {
  useAppStore.getState().setShortcutsModalOpen(false);
  useAppStore.setState({ notificationsPanelOpen: false });
});

describe("Esc in the toasts", () => {
  it("leaves the dialog under them open", async () => {
    const onClose = vi.fn();
    render(<><KubeToaster /><Toasts /><Dialog open onClose={onClose} title="Port forward"><button>Start forwarding</button></Dialog></>);
    const toast = screen.getByText(/Forwarding localhost/);
    toast.focus();
    fireEvent.keyDown(toast, { key: "Escape" });
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("leaves the bell's panel open", () => {
    useAppStore.setState({ currentContext: "prod", notificationsPanelOpen: true });
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><KubeToaster /><Toasts /><ProblemInbox /></MemoryRouter></QueryClientProvider>);
    fireEvent.keyDown(screen.getByText(/Forwarding localhost/), { key: "Escape" });
    expect(useAppStore.getState().notificationsPanelOpen).toBe(true);
  });

  it("leaves the shortcut list open too", () => {
    render(<><KubeToaster /><Toasts /><KeyboardShortcuts /></>);
    act(() => useAppStore.getState().setShortcutsModalOpen(true));
    fireEvent.keyDown(screen.getByText(/Forwarding localhost/), { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument();
  });
});
