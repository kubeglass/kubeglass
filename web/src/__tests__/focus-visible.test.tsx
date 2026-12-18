// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * test-setup.ts makes :focus-visible follow the last input, as a browser
 * does, where jsdom 31 matches it on every focus. Tooltip and DataList tell
 * the keyboard's focus from the pointer's by it, so their tests rest on it.
 */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

const visible = (el: Element) => el.matches(":focus-visible");

function Page() {
  return (
    <>
      <button type="button">First</button>
      <button type="button">Second</button>
      <input aria-label="Name" />
      <input aria-label="Read only" readOnly />
      <input aria-label="Agree" type="checkbox" />
      <textarea aria-label="Notes" />
      <div role="textbox" aria-label="Editor" aria-multiline="true" contentEditable suppressContentEditableWarning tabIndex={0}>text</div>
    </>
  );
}

describe(":focus-visible in the tests", () => {
  it("is off after a click or a tap on a button, and on after Tab", async () => {
    const user = userEvent.setup();
    render(<Page />);
    const first = screen.getByRole("button", { name: "First" });
    const second = screen.getByRole("button", { name: "Second" });
    await user.click(first);
    expect(first).toHaveFocus();
    expect(visible(first)).toBe(false);
    await user.pointer({ keys: "[TouchA]", target: second });
    expect(second).toHaveFocus();
    expect(visible(second)).toBe(false);
    await user.tab({ shift: true });
    expect(first).toHaveFocus();
    expect(visible(first)).toBe(true);
  });

  it("is on in a field that takes typing however its focus came, and off in one that doesn't", async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(screen.getByLabelText("Name"));
    expect(visible(screen.getByLabelText("Name"))).toBe(true);
    await user.click(screen.getByLabelText("Notes"));
    expect(visible(screen.getByLabelText("Notes"))).toBe(true);
    await user.click(screen.getByLabelText("Editor"));
    expect(visible(screen.getByLabelText("Editor"))).toBe(true);
    await user.click(screen.getByLabelText("Read only"));
    expect(visible(screen.getByLabelText("Read only"))).toBe(false);
    await user.click(screen.getByLabelText("Agree"));
    expect(visible(screen.getByLabelText("Agree"))).toBe(false);
  });

  it("stays off for a key with Ctrl, Alt or Meta, as a shortcut isn't moving through the page", async () => {
    const user = userEvent.setup();
    render(<Page />);
    const first = screen.getByRole("button", { name: "First" });
    const second = screen.getByRole("button", { name: "Second" });
    await user.click(first);
    await user.keyboard("{Control>}k{/Control}");
    act(() => second.focus());
    expect(visible(second)).toBe(false);
    await user.keyboard("{Meta>}k{/Meta}{Alt>}k{/Alt}");
    act(() => first.focus());
    expect(visible(first)).toBe(false);
    await user.keyboard("k");
    act(() => second.focus());
    expect(visible(second)).toBe(true);
  });

  // The shell's Ctrl+Shift+Up moves the focus from its text field to its toolbar.
  it("is on where a script moves the focus from an element that showed it, and off from one that didn't", async () => {
    const user = userEvent.setup();
    render(<Page />);
    const first = screen.getByRole("button", { name: "First" });
    const second = screen.getByRole("button", { name: "Second" });
    await user.click(screen.getByLabelText("Notes"));
    await user.keyboard("{Control>}{Shift>}{ArrowUp}{/Shift}{/Control}");
    act(() => first.focus());
    expect(visible(first)).toBe(true);
    act(() => second.focus());
    expect(visible(second)).toBe(true);
    await user.click(screen.getByLabelText("Agree"));
    act(() => first.focus());
    expect(visible(first)).toBe(false);
    act(() => first.blur());
    act(() => second.focus());
    expect(visible(second)).toBe(false);
  });

  it("is on for a script's focus before any input, as at a page's start, and only on the focused element", async () => {
    const user = userEvent.setup();
    render(<Page />);
    const first = screen.getByRole("button", { name: "First" });
    const second = screen.getByRole("button", { name: "Second" });
    act(() => first.focus());
    expect(visible(first)).toBe(true);
    expect(visible(second)).toBe(false);
    await user.click(second);
    act(() => first.focus());
    expect(visible(first)).toBe(false);
  });

  it("starts each test as a page does: the last test ended with a click", () => {
    render(<Page />);
    const first = screen.getByRole("button", { name: "First" });
    act(() => first.focus());
    expect(visible(first)).toBe(true);
  });

  it("leaves other selectors to jsdom", () => {
    render(<Page />);
    const first = screen.getByRole("button", { name: "First" });
    expect(first.matches("button")).toBe(true);
    expect(first.matches(":focus")).toBe(false);
    act(() => first.focus());
    expect(first.matches("button:focus")).toBe(true);
  });
});
