// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { act } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const listeners = new Set<() => void>();

const storeState = {
  currentContext: "prod",
  impersonation: null as { user: string; groups: string[] } | null,
  stopImpersonating: vi.fn(),
  startImpersonating: vi.fn(),
};

vi.mock("@/stores/appStore", async () => {
  const React = await import("react");

  return {
    useAppStore: (selector: (state: typeof storeState) => unknown) => React.useSyncExternalStore(
      (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      () => selector(storeState),
      () => selector(storeState),
    ),
  };
});

vi.mock("@/components/ui", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>{children}</button>
  ),
}));

import { OPEN_IMPERSONATE_EVENT } from "@/lib/app-events";

import { ImpersonationBanner } from "../ImpersonationBanner";

describe("ImpersonationBanner", () => {
  beforeEach(() => {
    listeners.clear();
    storeState.impersonation = null;
    storeState.currentContext = "prod";
    storeState.stopImpersonating.mockReset();
    storeState.startImpersonating.mockReset();
  });

  it("does not throw when impersonation becomes active after render", () => {
    render(<ImpersonationBanner />);

    expect(screen.queryByText(/impersonating/i)).not.toBeInTheDocument();

    storeState.impersonation = { user: "alice", groups: ["devs"] };

    expect(() => {
      act(() => {
        listeners.forEach((listener) => listener());
      });
    }).not.toThrow();

    expect(screen.getByRole("status")).toHaveTextContent(/impersonating/i);
    expect(screen.getByText(/alice/i)).toBeInTheDocument();
  });

  it("does not throw when impersonation is cleared and the banner hides", () => {
    storeState.impersonation = { user: "alice", groups: ["devs"] };
    const { container } = render(<ImpersonationBanner />);

    expect(screen.getByRole("status")).toHaveTextContent(/impersonating/i);

    storeState.impersonation = null;

    expect(() => {
      act(() => {
        listeners.forEach((listener) => listener());
      });
    }).not.toThrow();

    expect(container).toBeEmptyDOMElement();
  });

  it("stops impersonating when the stop action is pressed", () => {
    storeState.impersonation = { user: "alice", groups: ["devs"] };

    render(<ImpersonationBanner key="visible" />);

    fireEvent.click(screen.getByRole("button", { name: /stop impersonating/i }));

    expect(storeState.stopImpersonating).toHaveBeenCalledTimes(1);
  });

  it("opens the dialog with groups when the palette's >impersonate asks", () => {
    render(<ImpersonationBanner />);
    act(() => { window.dispatchEvent(new Event(OPEN_IMPERSONATE_EVENT)); });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByLabelText(/groups/i)).toBeInTheDocument();
  });

  it("says the other clusters are read and changed as you", () => {
    storeState.impersonation = { user: "alice", groups: [] };
    render(<ImpersonationBanner />);
    expect(screen.getByRole("status")).toHaveTextContent("Impersonating alice · Other clusters are read and changed as you.");
  });

  // Tab left the dialog for the page behind it, and on close the focus was on nothing.
  it("keeps the keyboard in the Act As dialog and gives it back to what opened it", async () => {
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    render(<><button type="button">User menu</button><ImpersonationBanner /><button type="button">Exit demo</button></>);
    screen.getByRole("button", { name: "User menu" }).focus();
    act(() => { window.dispatchEvent(new Event(OPEN_IMPERSONATE_EVENT)); });
    const dialog = screen.getByRole("dialog", { name: "Act as another user" });
    await act(async () => {});
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    const controls = [...dialog.querySelectorAll<HTMLElement>("button:not([disabled]), input")];
    controls.at(-1)!.focus();
    fireEvent.keyDown(controls.at(-1)!, { key: "Tab" });
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    // The fields have the edge every other form's have.
    expect(screen.getByLabelText(/user/i, { selector: "input" })).toHaveClass("kg-input");

    fireEvent.keyDown(window, { key: "Escape" });
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "User menu" }));
    vi.restoreAllMocks();
  });

  // Act As is the cluster's it was asked on; Start after a switch acted as them on the other one.
  it("closes the Act As dialog when the tab switches cluster", () => {
    render(<ImpersonationBanner />);
    act(() => { window.dispatchEvent(new Event(OPEN_IMPERSONATE_EVENT)); });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    storeState.currentContext = "staging";
    act(() => { listeners.forEach((listener) => listener()); });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
