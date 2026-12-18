// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tests for the ConfirmDialog component.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { useAppStore } from "@/stores/appStore";

import { confirm, confirmDelete, ConfirmDialog, ConfirmProvider, type DeleteChoice } from "../dialogs/ConfirmDialog";

// Suppress React portal / console.error noise
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ConfirmDialog", () => {
  it("renders nothing when not open", () => {
    const { container } = render(
      <ConfirmDialog open={false} onClose={() => {}} onConfirm={() => {}} />
    );
    // Dialog should not be in the DOM.
    expect(container.innerHTML).toBe("");
  });

  it("renders title and buttons when open", () => {
    render(
      <ConfirmDialog
        open={true}
        onClose={() => {}}
        onConfirm={() => {}}
        title="Delete Pod?"
        confirmLabel="Delete"
        cancelLabel="Keep"
      />
    );
    expect(screen.getByText("Delete Pod?")).toBeTruthy();
    expect(screen.getByText("Delete")).toBeTruthy();
    expect(screen.getByText("Keep")).toBeTruthy();
  });

  it("renders description", () => {
    render(
      <ConfirmDialog
        open={true}
        onClose={() => {}}
        onConfirm={() => {}}
        description="This can't be undone."
      />
    );
    expect(screen.getByText("This can't be undone.")).toBeTruthy();
  });

  it("calls onConfirm when confirm is clicked", () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        open={true}
        onClose={() => {}}
        onConfirm={onConfirm}
        confirmLabel="Yes"
      />
    );
    fireEvent.click(screen.getByText("Yes"));
    // The animateOut callback fires after 150ms
    vi.advanceTimersByTime(200);
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("calls onClose when cancel is clicked", () => {
    const onClose = vi.fn();
    render(
      <ConfirmDialog
        open={true}
        onClose={onClose}
        onConfirm={() => {}}
        cancelLabel="Nope"
      />
    );
    fireEvent.click(screen.getByText("Nope"));
    // The animateOut callback fires after 150ms
    vi.advanceTimersByTime(200);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("uses default title when none provided", () => {
    render(
      <ConfirmDialog open={true} onClose={() => {}} onConfirm={() => {}} />
    );
    expect(screen.getByText("Are you sure?")).toBeTruthy();
  });

  it("disables confirm button when confirmText does not match", () => {
    render(
      <ConfirmDialog
        open={true}
        onClose={() => {}}
        onConfirm={() => {}}
        confirmText="delete-me"
        confirmLabel="Confirm"
      />
    );
    const confirmBtn = screen.getByText("Confirm");
    expect(confirmBtn.hasAttribute("disabled") || confirmBtn.closest("button")?.disabled).toBeTruthy();
  });

  it("enables confirm button when confirmText matches", () => {
    render(
      <ConfirmDialog
        open={true}
        onClose={() => {}}
        onConfirm={() => {}}
        confirmText="delete-me"
        confirmLabel="Confirm"
      />
    );
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "delete-me" } });
    const confirmBtn = screen.getByText("Confirm").closest("button");
    expect(confirmBtn?.disabled).toBeFalsy();
  });

  it("has no a11y violations when open", async () => {
    vi.useRealTimers();
    const { container } = render(
      <ConfirmDialog
        open={true}
        onClose={() => {}}
        onConfirm={() => {}}
        title="Delete Pod?"
        description="This can't be undone."
        confirmLabel="Delete"
        cancelLabel="Cancel"
      />
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("renders danger variant with red styling", () => {
    const { container } = render(
      <ConfirmDialog open={true} onClose={() => {}} onConfirm={() => {}} variant="danger" />,
    );
    expect(container.querySelector(".text-status-error")).toBeTruthy();
  });

  it("renders warning variant", () => {
    const { container } = render(
      <ConfirmDialog open={true} onClose={() => {}} onConfirm={() => {}} variant="warning" />,
    );
    expect(container.querySelector(".text-status-warning")).toBeTruthy();
  });

  it("shows loading spinner on confirm button", () => {
    const { container } = render(
      <ConfirmDialog open={true} onClose={() => {}} onConfirm={() => {}} loading={true} />,
    );
    expect(container.querySelector("svg.animate-spin")).toBeTruthy();
  });

  it("disables buttons when loading", () => {
    render(
      <ConfirmDialog open={true} onClose={() => {}} onConfirm={() => {}} loading={true} confirmLabel="Go" />,
    );
    const btn = screen.getByText("Go").closest("button");
    expect(btn?.disabled).toBe(true);
  });

  it("closes on Escape key", () => {
    const onClose = vi.fn();
    render(<ConfirmDialog open={true} onClose={onClose} onConfirm={() => {}} />);
    fireEvent.keyDown(window, { key: "Escape" });
    vi.advanceTimersByTime(200);
    expect(onClose).toHaveBeenCalledOnce();
  });

  // Esc in a list with unsaved work in the pane asked, and the same press closed the question at once.
  it("stays open when the Escape that opened it goes on to the window", async () => {
    render(<ConfirmProvider />);
    let answer: Promise<boolean> | undefined;
    const ask = () => {
      // The press was made before the dialog opens, as a real one is.
      vi.setSystemTime(Date.now() + 5);
      flushSync(() => { answer = confirm({ title: "Discard your YAML edits?", description: "" }); });
    };
    document.addEventListener("keydown", ask, { once: true });
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.getByRole("dialog", { name: "Discard your YAML edits?" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    act(() => { vi.advanceTimersByTime(200); });
    await expect(answer).resolves.toBe(false);
  });

  it("closes on a click beside the panel", () => {
    const onClose = vi.fn();
    render(
      <ConfirmDialog open={true} onClose={onClose} onConfirm={() => {}} />,
    );
    fireEvent.click(screen.getByRole("dialog").parentElement!);
    vi.advanceTimersByTime(200);
    expect(onClose).toHaveBeenCalledOnce();
  });

  // At 200 % zoom a delete with its options was 600 px tall in a 450 px
  // window: its title and buttons were outside it, and nothing scrolled.
  it("keeps the title and buttons in sight while its fields scroll", () => {
    render(<ConfirmDialog open={true} onClose={() => {}} onConfirm={() => {}} title="Delete web?" confirmText="web" />);
    const dialog = screen.getByRole("dialog");
    expect(dialog.className).toContain("max-h-[calc(100dvh-2rem)]");
    const field = screen.getByRole("textbox", { name: /Type web to confirm/ });
    const scroller = field.closest(".overflow-y-auto")!;
    expect(scroller).toBeTruthy();
    expect(scroller.contains(screen.getByText("Delete web?"))).toBe(false);
    expect(scroller.contains(screen.getByRole("button", { name: "Cancel" }))).toBe(false);
  });

  // The field showed the name as its placeholder, so it looked filled in, and that was its only name.
  it("names the type-the-name field with its instruction, and leaves it empty", () => {
    render(<ConfirmDialog open={true} onClose={() => {}} onConfirm={() => {}} title="Delete web?" confirmText="web" />);
    const field = screen.getByRole("textbox", { name: "Type web to confirm:" });
    expect(field).not.toHaveAttribute("placeholder");
    expect(field).toHaveValue("");
  });

  it("closes via X button", () => {
    const onClose = vi.fn();
    render(<ConfirmDialog open={true} onClose={onClose} onConfirm={() => {}} />);
    fireEvent.click(screen.getByLabelText("Close dialog"));
    vi.advanceTimersByTime(200);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("Enter key in confirmText input triggers confirm when text matches", () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        open={true}
        onClose={() => {}}
        onConfirm={onConfirm}
        confirmText="yes"
      />,
    );
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "yes" } });
    fireEvent.keyDown(input, { key: "Enter" });
    vi.advanceTimersByTime(200);
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("Enter key in confirmText does nothing when text does not match", () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        open={true}
        onClose={() => {}}
        onConfirm={onConfirm}
        confirmText="yes"
      />,
    );
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "no" } });
    fireEvent.keyDown(input, { key: "Enter" });
    vi.advanceTimersByTime(200);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("confirm button does nothing when loading", () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog open={true} onClose={() => {}} onConfirm={onConfirm} loading={true} confirmLabel="Go" />,
    );
    fireEvent.click(screen.getByText("Go"));
    vi.advanceTimersByTime(200);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

// Imperative confirm() + ConfirmProvider
describe("ConfirmProvider + confirm()", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("resolves true when user confirms", async () => {
    render(<ConfirmProvider />);
    let result: boolean | undefined;
    act(() => {
      void confirm({ title: "Sure?" }).then((v) => { result = v; });
    });
    vi.advanceTimersByTime(50);
    // The dialog should now be open
    expect(screen.getByText("Sure?")).toBeTruthy();
    fireEvent.click(screen.getByText("Confirm"));
    vi.advanceTimersByTime(200);
    await vi.runAllTimersAsync();
    expect(result).toBe(true);
  });

  it("resolves false when user cancels", async () => {
    render(<ConfirmProvider />);
    let result: boolean | undefined;
    act(() => {
      void confirm({ title: "Sure?" }).then((v) => { result = v; });
    });
    vi.advanceTimersByTime(50);
    fireEvent.click(screen.getByText("Cancel"));
    vi.advanceTimersByTime(200);
    await vi.runAllTimersAsync();
    expect(result).toBe(false);
  });

  // The caller went on while the closing dialog was still there, and its
  // focus trap took back the focus the caller gave: after a Helm repository's
  // remove, the next repository's button lost it to the dialog.
  it("goes on once the dialog has closed, so a focus the caller gives then stays", async () => {
    // On the clock: the close animation's end isn't in an act(), as in the app.
    vi.useRealTimers();
    render(<><button type="button">Next</button><ConfirmProvider /></>);
    const next = screen.getByRole("button", { name: "Next" });
    let asked: Promise<void> | undefined;
    act(() => {
      asked = confirm({ title: "Sure?" }).then((ok) => { if (ok) next.focus(); });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    await asked;
    expect(screen.queryByText("Sure?")).toBeNull();
    expect(next).toHaveFocus();
  });

  it("rejects previous pending confirm when new one is opened", async () => {
    render(<ConfirmProvider />);
    let firstResult: boolean | undefined;
    let secondResult: boolean | undefined;
    act(() => {
      void confirm({ title: "First?" }).then((v) => { firstResult = v; });
    });
    vi.advanceTimersByTime(50);
    // Open a second confirm before resolving the first
    act(() => {
      void confirm({ title: "Second?" }).then((v) => { secondResult = v; });
    });
    vi.advanceTimersByTime(50);
    // First should be auto-rejected (resolved as false)
    await vi.runAllTimersAsync();
    expect(firstResult).toBe(false);
    // Confirm the second
    fireEvent.click(screen.getByText("Confirm"));
    vi.advanceTimersByTime(200);
    await vi.runAllTimersAsync();
    expect(secondResult).toBe(true);
  });
});

describe("confirmDelete()", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const ask = (deleteOptions: Parameters<typeof confirmDelete>[0]["deleteOptions"]) => {
    const out: { choice?: DeleteChoice | null } = {};
    act(() => {
      void confirmDelete({ title: "Delete it?", confirmLabel: "Delete", deleteOptions }).then((v) => { out.choice = v; });
    });
    vi.advanceTimersByTime(50);
    return out;
  };
  const press = async (name: string) => {
    fireEvent.click(screen.getByRole("button", { name }));
    vi.advanceTimersByTime(200);
    await vi.runAllTimersAsync();
  };

  it("sends kubectl's defaults when nothing is changed", async () => {
    render(<ConfirmProvider />);
    const out = ask({ gracePeriod: true, cascade: true });
    expect(screen.getByLabelText("Grace period (seconds)")).toHaveValue("");
    expect(screen.getByLabelText("Objects it owns")).toHaveValue("Background");
    await press("Delete");
    expect(out.choice).toEqual({});
  });

  it("returns the grace period and cascade chosen", async () => {
    render(<ConfirmProvider />);
    const out = ask({ gracePeriod: true, cascade: true });
    fireEvent.change(screen.getByLabelText("Grace period (seconds)"), { target: { value: "5" } });
    expect(screen.getByText("The containers get 5 seconds to stop.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Objects it owns"), { target: { value: "Orphan" } });
    await press("Delete");
    expect(out.choice).toEqual({ gracePeriod: 5, propagation: "Orphan" });
  });

  // 2.5 and -1 turned Delete off while the hint read "2.5 seconds" and "-1 second".
  it("says a grace period that isn't whole seconds, 0 or more, is wrong, and why Delete is off", () => {
    render(<ConfirmProvider />);
    ask({ gracePeriod: true });
    const field = screen.getByLabelText("Grace period (seconds)");
    for (const value of ["2.5", "-1"]) {
      fireEvent.change(field, { target: { value } });
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(field).toHaveAccessibleDescription("Whole seconds, 0 or more. kubectl ignores a negative one: leave it empty for the pod's own grace period.");
      expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    }
    fireEvent.change(field, { target: { value: "30" } });
    expect(field).not.toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription("The containers get 30 seconds to stop.");
  });

  // A number field reads text the browser can't parse (2e, -, 5s in Firefox) as empty, so no error showed and Delete stayed on.
  it("says text that isn't a number is wrong, and turns Delete off", () => {
    render(<ConfirmProvider />);
    ask({ gracePeriod: true });
    const field = screen.getByLabelText("Grace period (seconds)");
    for (const value of ["2e", "-", "5s"]) {
      fireEvent.change(field, { target: { value } });
      expect(field).toHaveValue(value);
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(field).toHaveAccessibleDescription("Whole seconds, 0 or more. kubectl ignores a negative one: leave it empty for the pod's own grace period.");
      expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    }
  });

  it("starts a force delete at zero and says what that does", async () => {
    render(<ConfirmProvider />);
    const out = ask({ gracePeriod: true, initialGrace: 0 });
    expect(screen.getByLabelText("Grace period (seconds)")).toHaveValue("0");
    expect(screen.getByText(/removes it at once/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Objects it owns")).toBeNull();
    await press("Delete");
    expect(out.choice).toEqual({ gracePeriod: 0 });
  });

  it("resolves null when canceled, and confirm() stays a boolean", async () => {
    render(<ConfirmProvider />);
    const out = ask({ cascade: true });
    await press("Cancel");
    expect(out.choice).toBeNull();
    let plain: boolean | undefined;
    act(() => { void confirm({ title: "Sure?" }).then((v) => { plain = v; }); });
    vi.advanceTimersByTime(50);
    await press("Confirm");
    expect(plain).toBe(true);
  });
});

describe("ConfirmDialog guard", () => {
  afterEach(() => useAppStore.setState({ currentContext: "", clusterMarks: {} }));

  const open = (props: Partial<Parameters<typeof ConfirmDialog>[0]> = {}) =>
    render(<ConfirmDialog open onClose={() => {}} onConfirm={() => {}} title="Delete web?" confirmLabel="Delete" variant="danger" {...props} />);

  it("on production, names the cluster and asks for the name before deleting", () => {
    useAppStore.setState({ currentContext: "shop-eu", clusterMarks: { "shop-eu": { production: true } } });
    open({ guard: { destructive: true, typeName: "web" } });
    expect(screen.getByText("shop-eu is a production cluster.")).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Delete" });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: /Type web to confirm/ }), { target: { value: "web" } });
    expect(button).toBeEnabled();
  });

  it("drops the typing once the user says a guessed cluster isn't production", () => {
    useAppStore.setState({ currentContext: "shop-prod" });
    open({ guard: { destructive: true, typeName: "web" } });
    expect(screen.getByText(/looks like a production cluster/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "It isn't production" }));
    expect(useAppStore.getState().clusterMarks["shop-prod"]).toEqual({ production: false });
    expect(screen.queryByRole("textbox", { name: /Type web to confirm/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
  });

  it("says Argo CD can undo the change, without asking more off production", () => {
    useAppStore.setState({ currentContext: "lab" });
    open({ guard: { objects: [{ metadata: { labels: { "argocd.argoproj.io/instance": "shop" } } }], destructive: true } });
    expect(screen.getByText(/Argo CD manages this object for application shop/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(/Argo CD manages this object/);
  });
});
