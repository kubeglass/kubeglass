// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ mac: false }));
vi.mock("@/lib/utils", async (orig) => ({
  ...(await orig<object>()),
  get isMac() { return platform.mac; },
}));

import { KeyboardShortcuts } from "@/components/dialogs/KeyboardShortcuts";
import { useKeyView } from "@/lib/key-views";
import { useAppStore } from "@/stores/appStore";

/** The keys a line of the list shows for a description. */
function keysFor(description: string): string {
  const line = screen.getByText(description).closest("div.flex.items-center.justify-between");
  return [...(line?.querySelectorAll("kbd") ?? [])].map((k) => k.textContent).join(" ");
}

/** The keys of every line with this description (the logs and the terminal both have Full screen). */
const keysOfAll = (description: string) => screen.getAllByText(description).map((el) =>
  [...(el.closest("div.flex.items-center.justify-between")?.querySelectorAll("kbd") ?? [])].map((k) => k.textContent).join(" "));

/** Every key the list shows. */
const allKeys = () => [...document.querySelectorAll("[role=dialog] kbd")].map((k) => k.textContent ?? "");

function show(mac: boolean) {
  platform.mac = mac;
  useAppStore.getState().setShortcutsModalOpen(true);
  render(<KeyboardShortcuts />);
}

afterEach(() => {
  useAppStore.getState().setShortcutsModalOpen(false);
  platform.mac = false;
});

describe("KeyboardShortcuts", () => {
  // A list to read, holding no change: Cmd/Ctrl+K opens the palette over it.
  it("marks itself an overlay that holds no change", () => {
    show(false);
    expect(document.querySelector("[role=dialog]")).toHaveAttribute("data-holds-no-change");
  });

  it("lists the log viewer's 0 as going back to the line count, as the viewer does, and 1-5 as times", () => {
    show(false);
    expect(keysFor("Back to the line count you last picked")).toBe("0");
    expect(keysFor("Last 1m, 5m, 15m, 30m or 1h")).toBe("1-5");
  });

  it("on a Mac writes ⌘ and the Mac's symbols", () => {
    show(true);
    expect(keysFor("Show or hide the quick commands bar")).toBe("⇧⌘P");
    expect(keysFor("Open command palette")).toBe("⌘K");
    expect(keysFor("Delete, with grace period and cascade options")).toBe("⌃D");
    expect(keysOfAll("Full screen")).toEqual(["f", "⇧⌘F"]);
  });

  it("off a Mac writes Ctrl, and no ⌘ anywhere", () => {
    show(false);
    expect(keysFor("Open command palette")).toBe("Ctrl+K");
    expect(keysFor("Search in terminal")).toBe("Ctrl+Shift+F Ctrl+F");
    expect(keysFor("New dock tab")).toBe("Ctrl+Shift+`");
    expect(allKeys().filter((k) => /[⌘⌃⇧⌥]/.test(k))).toEqual([]);
    // The terminal's full screen is the toolbar's there: Ctrl+Shift+F finds. The logs' f stays.
    expect(keysOfAll("Full screen")).toEqual(["f"]);
  });

  it("never lists a key the browser keeps on the platform", () => {
    show(false);
    for (const k of ["Ctrl+T", "Ctrl+W", "Ctrl+Shift+T", "Ctrl+Shift+W", "Ctrl+Shift+N"]) expect(allKeys(), k).not.toContain(k);
  });

  it("never lists a key the browser keeps on a Mac", () => {
    show(true);
    for (const k of ["⌘T", "⌘W", "⇧⌘T", "⇧⌘W", "⇧⌘[", "⇧⌘]"]) expect(allKeys(), k).not.toContain(k);
    expect(keysFor("New dock tab")).toBe("⌃⇧T");
    expect(keysFor("Previous tab")).toBe("⌃⇧[");
  });

  it("says where a k9s key moved, in this platform's keys", () => {
    show(false);
    expect(screen.getByText("Kill a pod (Ctrl+K opens the palette)")).toBeInTheDocument();
    expect(screen.getByText("Wide columns (Ctrl+W closes the browser tab)")).toBeInTheDocument();
  });

  it("on a Mac says k9s's Ctrl-K is the Control key, and that ⇧K kills here, not ⌘K", () => {
    show(true);
    expect(keysFor("Kill a pod (⌃K in k9s, ⇧K here)")).toBe("Ctrl-K ⇧K");
    expect(screen.queryByText(/⌘K opens the palette/)).toBeNull();
  });

  it("doesn't say Ctrl-W closes the tab on a Mac, where it doesn't", () => {
    show(true);
    expect(screen.getByText("Wide columns")).toBeInTheDocument();
    expect(screen.queryByText(/closes the/)).toBeNull();
  });

  // On a pod's Logs tab the logs' keys were the sixth section, 100 rows down.
  describe("on this page", () => {
    function Page({ views }: { views: ("lists" | "logs" | "pages")[] }) {
      useKeyView("lists", views.includes("lists"));
      useKeyView("logs", views.includes("logs"));
      useKeyView("pages", views.includes("pages"));
      return (
        <>
          <div data-log-viewer=""><button>log lines</button></div>
          <KeyboardShortcuts />
        </>
      );
    }
    const headings = () => [...document.querySelectorAll("[role=dialog] h3, [role=dialog] h4")].map((h) => `${h.tagName}:${h.textContent}`);
    const summaries = () => [...document.querySelectorAll("[role=dialog] summary")].map((s) => s.textContent);
    const open = () => act(() => useAppStore.getState().setShortcutsModalOpen(true));

    it("lists the keys of the views on screen first, then the ones that work everywhere", () => {
      render(<Page views={["lists"]} />);
      open();
      expect(headings().slice(0, 3)).toEqual(["H3:On this page", "H4:Lists", "H3:Everywhere"]);
      // The other pages' keys, the filter syntax and k9s are folded; the filter is a list's, so it is open here.
      expect(summaries()).toEqual(["Other pages", "Filter syntax", "Coming from k9s"]);
      expect(screen.getByText("Filter syntax").closest("details")).toHaveAttribute("open");
      expect(screen.getByText("Coming from k9s").closest("details")).not.toHaveAttribute("open");
    });

    // With a list's side pane open, 1-9 picked namespaces while the help said they switch tabs.
    it("says 1-9 pick favorite namespaces in a list, where they don't switch tabs", () => {
      render(<Page views={["lists"]} />);
      open();
      expect(screen.getByText(/^Switch to tab N on pages with tabs/)).toHaveTextContent("Switch to tab N on pages with tabs; in a list, a favorite namespace");
    });

    it("puts the view the focus was in first", () => {
      render(<Page views={["pages", "logs"]} />);
      screen.getByText("log lines").focus();
      open();
      expect(headings().slice(0, 4)).toEqual(["H3:On this page", "H4:Logs", "H4:Detail pages", "H3:Everywhere"]);
    });

    it("has nothing on this page where no view has keys of its own, and folds the filter syntax", () => {
      render(<Page views={[]} />);
      open();
      expect(headings()[0]).toBe("H3:Everywhere");
      expect(screen.getByText("Filter syntax").closest("details")).not.toHaveAttribute("open");
    });
  });
});
