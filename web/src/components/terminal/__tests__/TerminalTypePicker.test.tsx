// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { TerminalTypePicker } from "@/components/terminal/TerminalTypePicker";

describe("TerminalTypePicker", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: vi.fn(() => null),
    });
  });

  it("closes on backdrop click", () => {
    const onClose = vi.fn();

    render(
      <TerminalTypePicker
        localShellEnabled={true}
        nodeShellEnabled
        onClose={onClose}
        onSelect={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("dialog", { name: "New tab" }));

    expect(onClose).toHaveBeenCalledOnce();
  });

  // In the dock at 1440x900 the chooser was taller than the dock, and its title was cut off at the top.
  it("sets the options side by side in a wide dock, and scrolls from its top in a short one", () => {
    const onClose = vi.fn();
    render(<TerminalTypePicker localShellEnabled nodeShellEnabled onClose={onClose} onSelect={() => {}} />);
    const dialog = screen.getByRole("dialog", { name: "New tab" });
    // A container query on the dock's width puts the four options in one row.
    expect(dialog).toHaveClass("@container", "overflow-y-auto");
    expect(screen.getByRole("listbox")).toHaveClass("@4xl:grid-cols-4");
    // The box that centers it grows with it instead of pushing its top out of reach.
    const centering = dialog.firstElementChild as HTMLElement;
    expect(centering).toHaveClass("min-h-full");
    expect(dialog).not.toHaveClass("flex");
    fireEvent.click(centering);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("does not allow selecting local shell when backend support is disabled", () => {
    const onSelect = vi.fn();

    render(
      <TerminalTypePicker
        localShellEnabled={false}
        nodeShellEnabled
        onClose={() => {}}
        onSelect={onSelect}
      />,
    );

    const localShellOption = screen.getByRole("option", { name: /Local shell/i });
    expect(localShellOption).toHaveAttribute("aria-disabled", "true");

    fireEvent.click(localShellOption);
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole("dialog", { name: "New tab" }), { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("pod-exec");
  });

  it("opens no shell on a read-only cluster, and says why; logs stay", () => {
    const onSelect = vi.fn();

    render(
      <TerminalTypePicker
        localShellEnabled
        nodeShellEnabled
        shellsOff="Shells are off: you marked lab read-only."
        onClose={() => {}}
        onSelect={onSelect}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("you marked lab read-only");
    for (const name of [/Local shell/i, /Pod exec/i, /Node shell/i]) {
      const option = screen.getByRole("option", { name });
      expect(option).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(option);
    }
    expect(onSelect).not.toHaveBeenCalled();
    // Reading logs changes nothing, so it is the one choice left.
    fireEvent.keyDown(screen.getByRole("dialog", { name: "New tab" }), { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("pod-logs");
  });

  it("offers pod logs", () => {
    const onSelect = vi.fn();
    render(<TerminalTypePicker localShellEnabled nodeShellEnabled onClose={() => {}} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("option", { name: /Pod logs/i }));
    expect(onSelect).toHaveBeenCalledWith("pod-logs");
  });

  it("offered by an empty panel, leaves the focus where it was and is no dialog", async () => {
    const before = document.createElement("button");
    document.body.appendChild(before);
    before.focus();
    const onClose = vi.fn();
    render(<TerminalTypePicker localShellEnabled={false} nodeShellEnabled onClose={onClose} onSelect={() => {}} modal={false} />);
    const offered = screen.getByRole("group", { name: "New tab" });
    expect(offered).not.toHaveAttribute("aria-modal");
    expect(screen.queryByRole("dialog")).toBeNull();
    await new Promise((r) => requestAnimationFrame(r));
    // j and k still reach the list behind it.
    expect(document.activeElement).toBe(before);
    // A click beside the options doesn't close it: it is the panel's content.
    fireEvent.click(offered);
    expect(onClose).not.toHaveBeenCalled();
    before.remove();
  });

  it("asked for, takes the focus", async () => {
    render(<TerminalTypePicker localShellEnabled={false} nodeShellEnabled onClose={() => {}} onSelect={() => {}} />);
    await new Promise((r) => requestAnimationFrame(r));
    expect(document.activeElement).toBe(screen.getByRole("option", { name: /Pod exec/i }));
  });

  it("has no accessibility violations", async () => {
    const { container } = render(
      <TerminalTypePicker
        localShellEnabled={true}
        nodeShellEnabled
        onClose={() => {}}
        onSelect={() => {}}
      />,
    );

    expect(await axe(container)).toHaveNoViolations();
  });
});

describe("TerminalTypePicker node shell", () => {
  it("disables node shells the server turned off and says how to allow them", () => {
    const onSelect = vi.fn();
    render(
      <TerminalTypePicker
        localShellEnabled={true}
        nodeShellEnabled={false}
        onClose={() => {}}
        onSelect={onSelect}
      />,
    );
    const option = screen.getByRole("option", { name: /node shell/i });
    expect(option).toBeDisabled();
    expect(screen.getByText(/KUBEGLASS_ENABLE_NODE_SHELL=true/)).toBeInTheDocument();
  });
});
