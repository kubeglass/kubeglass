// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { Dialog } from "@/components/ui/Dialog";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("Dialog", () => {
  it("renders nothing when closed", () => {
    render(<Dialog open={false} onClose={() => {}}>Content</Dialog>);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders dialog when open", () => {
    render(<Dialog open={true} onClose={() => {}}>Content</Dialog>);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("Content")).toBeTruthy();
  });

  it("renders title in header", () => {
    render(<Dialog open={true} onClose={() => {}} title="Edit Pod">Body</Dialog>);
    expect(screen.getByText("Edit Pod")).toBeTruthy();
  });

  it("sets aria-labelledby when title is given", () => {
    render(<Dialog open={true} onClose={() => {}} title="Edit">Body</Dialog>);
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-labelledby")).toBeTruthy();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
  });

  it("renders description when provided", () => {
    render(
      <Dialog open={true} onClose={() => {}} title="Confirm" description="This action is permanent.">
        Body
      </Dialog>,
    );
    expect(screen.getByText("This action is permanent.")).toBeTruthy();
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-describedby")).toBeTruthy();
  });

  it("renders close button by default", () => {
    render(<Dialog open={true} onClose={() => {}}>Body</Dialog>);
    expect(screen.getByLabelText("Close dialog")).toBeTruthy();
  });

  // A revert or a fix closed with Esc while it ran never said how it ended.
  it("stays open while busy: Esc, the X and a click beside it wait", () => {
    const onClose = vi.fn();
    render(<Dialog open busy onClose={onClose} title="Revert">Body</Dialog>);
    fireEvent.keyDown(window, { key: "Escape" });
    const close = screen.getByRole("button", { name: "Close dialog" });
    expect(close).toBeDisabled();
    fireEvent.click(close);
    fireEvent.click(screen.getByRole("dialog").parentElement!);
    act(() => { vi.advanceTimersByTime(300); });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("hides close button when showClose=false", () => {
    render(<Dialog open={true} onClose={() => {}} showClose={false}>Body</Dialog>);
    expect(screen.queryByLabelText("Close dialog")).toBeNull();
  });

  it("calls onClose when close button is clicked", () => {
    const onClose = vi.fn();
    render(<Dialog open={true} onClose={onClose}>Body</Dialog>);
    fireEvent.click(screen.getByLabelText("Close dialog"));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps focus inside the dialog until the exit animation completes", () => {
    const onClose = vi.fn();
    const outsideButton = document.createElement("button");
    outsideButton.textContent = "Outside";
    document.body.appendChild(outsideButton);
    outsideButton.focus();

    render(<Dialog open={true} onClose={onClose}>Body</Dialog>);

    const closeButton = screen.getByLabelText("Close dialog");
    closeButton.focus();
    fireEvent.click(closeButton);

    expect(document.activeElement).toBe(closeButton);
    expect(document.activeElement).not.toBe(outsideButton);
  });

  it("calls onClose on ESC key", () => {
    const onClose = vi.fn();
    render(<Dialog open={true} onClose={onClose}>Body</Dialog>);
    fireEvent.keyDown(window, { key: "Escape" });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("calls onClose on a click beside the panel", () => {
    const onClose = vi.fn();
    render(<Dialog open={true} onClose={onClose}>Body</Dialog>);
    // The overlay over the backdrop takes the click: it is what scrolls.
    fireEvent.click(screen.getByRole("dialog").parentElement!);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("prevents backdrop dismiss when preventBackdropClose is true", () => {
    const onClose = vi.fn();
    render(<Dialog open={true} onClose={onClose} preventBackdropClose>Body</Dialog>);
    fireEvent.click(screen.getByRole("dialog").parentElement!);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("applies size class", () => {
    render(<Dialog open={true} onClose={() => {}} size="lg">Body</Dialog>);
    const dialog = screen.getByRole("dialog");
    expect(dialog.className).toContain("max-w-lg");
  });

  it("renders Footer compound component", () => {
    render(
      <Dialog open={true} onClose={() => {}}>
        Body
        <Dialog.Footer>
          <button>Cancel</button>
          <button>Save</button>
        </Dialog.Footer>
      </Dialog>,
    );
    expect(screen.getByText("Cancel")).toBeTruthy();
    expect(screen.getByText("Save")).toBeTruthy();
  });

  it("doesn't close on a click inside the panel", () => {
    const onClose = vi.fn();
    render(<Dialog open={true} onClose={onClose} title="Edit">Body</Dialog>);
    fireEvent.click(screen.getByText("Body"));
    act(() => { vi.advanceTimersByTime(200); });
    expect(onClose).not.toHaveBeenCalled();
  });

  // At 200 % zoom a tall dialog's title and buttons were above and below the
  // window, and nothing scrolled.
  it("fits the window: the content scrolls between the title and the footer", () => {
    render(
      <Dialog open={true} onClose={() => {}} title="Edit">
        Body
        <Dialog.Footer><button>Save</button></Dialog.Footer>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.className).toContain("max-h-[calc(100dvh-2rem)]");
    const body = screen.getByText("Body");
    expect(body.className).toContain("overflow-y-auto");
    expect(body.className).toContain("min-h-0");
    expect(screen.getByText("Save").parentElement!.className).toContain("sticky");
    // Taller still than that, the overlay scrolls.
    expect(dialog.parentElement!.parentElement!.className).toContain("overflow-y-auto");
  });

  it("merges custom className", () => {
    render(<Dialog open={true} onClose={() => {}} className="my-custom">Body</Dialog>);
    expect(screen.getByRole("dialog").className).toContain("my-custom");
  });

  it("has no accessibility violations", async () => {
    vi.useRealTimers();
    const { container } = render(
      <Dialog open={true} onClose={() => {}} title="Accessible Dialog">
        <p>Dialog content for a11y check.</p>
      </Dialog>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
