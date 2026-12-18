// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tab and Shift+Tab stay in a trap whatever the browser's own Tab would do.
 * Safari by default tabs to text fields only, so from a dialog's one field
 * its Tab went to the page behind, never reaching the last button where the
 * trap used to wrap. jsdom moves no focus on Tab, as if the browser had
 * nowhere to go: what moves it here is the trap.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Dialog } from "@/components/ui/Dialog";

import { useFocusTrap } from "../useFocusTrap";

// jsdom lays nothing out; the trap only counts controls with boxes.
const visible = () => [{}] as unknown as DOMRectList;
HTMLElement.prototype.getClientRects = visible;

/** The Scale dialog's controls, over a page with a filter and a row. */
function ScalePage({ open = true }: { open?: boolean }) {
  return (
    <>
      <input aria-label="Filter Deployments" />
      <button>web</button>
      <Dialog open={open} onClose={() => {}} title="Scale web">
        <input aria-label="Replicas" />
        <button>One fewer</button>
        <button>Cancel</button>
        <button>Scale</button>
      </Dialog>
    </>
  );
}

const tab = (shiftKey = false) => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab", shiftKey });

describe("useFocusTrap's Tab order", () => {
  it("goes from a dialog's field to its next control, not to the page behind", () => {
    render(<ScalePage />);
    screen.getByLabelText("Replicas").focus();
    tab();
    expect(screen.getByText("One fewer")).toHaveFocus();
    tab();
    tab();
    expect(screen.getByText("Scale")).toHaveFocus();
  });

  it("wraps at either end, the close button included", () => {
    render(<ScalePage />);
    screen.getByText("Scale").focus();
    tab();
    expect(screen.getByLabelText("Close dialog")).toHaveFocus();
    tab(true);
    expect(screen.getByText("Scale")).toHaveFocus();
  });

  it("takes the focus back from the page behind", () => {
    render(<ScalePage />);
    screen.getByLabelText("Replicas").focus();
    screen.getByLabelText("Filter Deployments").focus();
    expect(screen.getByLabelText("Replicas")).toHaveFocus();
  });

  it("lets a menu opened from the dialog, a layer added after it, keep the focus", () => {
    render(<ScalePage />);
    screen.getByLabelText("Replicas").focus();
    const menu = document.createElement("div");
    menu.innerHTML = "<button>Copy name</button>";
    document.body.appendChild(menu);
    const item = screen.getByText("Copy name");
    item.focus();
    expect(item).toHaveFocus();
    menu.remove();
  });

  it("lets the focus go from a trap that isn't modal (the cluster switcher on a desktop)", () => {
    function Popover() {
      const ref = useFocusTrap<HTMLDivElement>(true);
      return (
        <>
          <input aria-label="Filter" />
          <div ref={ref} role="dialog" aria-modal="false"><button>staging</button></div>
        </>
      );
    }
    render(<Popover />);
    expect(screen.getByText("staging")).toHaveFocus();
    screen.getByLabelText("Filter").focus();
    expect(screen.getByLabelText("Filter")).toHaveFocus();
  });

  // The dock's pickers cover the dock only: the page above it stays in use.
  it("leaves the page alone for a trap that covers part of it (modal: false), and keeps Tab round it inside", () => {
    function DockPicker() {
      const ref = useFocusTrap<HTMLDivElement>(true, { modal: false });
      return (
        <>
          <input aria-label="Filter Deployments" />
          <div ref={ref} role="dialog" aria-label="New tab"><button>Local shell</button><button>Pod exec</button></div>
        </>
      );
    }
    render(<DockPicker />);
    expect(screen.getByText("Local shell")).toHaveFocus();
    tab();
    tab();
    expect(screen.getByText("Local shell")).toHaveFocus();
    const filter = screen.getByLabelText("Filter Deployments");
    filter.focus();
    expect(filter).toHaveFocus();
    const press = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    filter.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(false);
    expect(filter).toHaveFocus();
  });

  // Alt+T, Sonner's key, moves the focus to the toasts, which sit in the app, a layer before every dialog.
  it("lets the toasts take the focus from a modal dialog", () => {
    render(
      <>
        <section aria-label="Notifications alt+T"><ol data-sonner-toaster=""><li><button>Open</button></li></ol></section>
        <Dialog open onClose={() => {}} title="Port forward"><button>Start forwarding</button></Dialog>
      </>,
    );
    const toast = screen.getByText("Open");
    toast.focus();
    expect(toast).toHaveFocus();
  });

  it("brings Tab from nowhere (the page itself) back into the dialog, on from where the focus was", () => {
    render(<ScalePage />);
    screen.getByLabelText("Replicas").focus();
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "Tab" });
    expect(screen.getByText("One fewer")).toHaveFocus();
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "Tab", shiftKey: true });
    expect(screen.getByLabelText("Replicas")).toHaveFocus();
  });

  it("leaves a Tab that a control took for itself alone", () => {
    render(<ScalePage />);
    const field = screen.getByLabelText("Replicas");
    field.focus();
    field.addEventListener("keydown", (e) => e.preventDefault());
    tab();
    expect(field).toHaveFocus();
  });

  it("skips controls taken out of the order and the unchecked radios of a group", () => {
    function Choices() {
      const ref = useFocusTrap<HTMLDivElement>(true);
      return (
        <div ref={ref}>
          <button>First</button>
          <button tabIndex={-1}>Option two (arrow keys)</button>
          <input type="radio" name="rev" aria-label="Revision 1" />
          <input type="radio" name="rev" aria-label="Revision 2" defaultChecked />
          <button disabled>Off</button>
          <button>Last</button>
        </div>
      );
    }
    render(<Choices />);
    expect(screen.getByText("First")).toHaveFocus();
    tab();
    expect(screen.getByLabelText("Revision 2")).toHaveFocus();
    tab();
    expect(screen.getByText("Last")).toHaveFocus();
  });

  it("leaves Tab to the top one of two traps", () => {
    function Two() {
      const below = useFocusTrap<HTMLDivElement>(true);
      const above = useFocusTrap<HTMLDivElement>(true);
      return (
        <>
          <div ref={below} role="dialog" aria-modal="true"><button>Below</button></div>
          <div ref={above} role="dialog" aria-modal="true"><button>Above one</button><button>Above two</button></div>
        </>
      );
    }
    render(<Two />);
    screen.getByText("Above two").focus();
    tab();
    expect(screen.getByText("Above one")).toHaveFocus();
  });

  it("takes no Tab while its container is out of sight (a picker left open in the hidden dock)", () => {
    function Hidden() {
      const ref = useFocusTrap<HTMLDivElement>(true);
      return (
        <>
          <button>Page</button>
          <div style={{ display: "none" }}><div ref={ref} role="dialog" aria-modal="true"><button>Picker</button></div></div>
        </>
      );
    }
    render(<Hidden />);
    const page = screen.getByText("Page");
    page.focus();
    expect(page).toHaveFocus();
    const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    page.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});
