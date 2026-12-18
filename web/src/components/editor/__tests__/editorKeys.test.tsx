// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { LEAVE_WHEN, leaveOnEscape, nextTabbable, useEditorKeys } from "../editorKeys";

/** Enough of Monaco's editor for leaveOnEscape: the action it adds, its box and its focus. */
function fakeEditor(box: HTMLElement) {
  const actions: { keybindings?: number[]; keybindingContext?: string; run: () => void }[] = [];
  const focusText = vi.fn(() => box.querySelector("textarea")?.focus());
  const listeners: Record<string, () => void> = {};
  const editor = {
    addAction: (a: (typeof actions)[number]) => { actions.push(a); return { dispose() {} }; },
    getContainerDomNode: () => box,
    getDomNode: () => box,
    focus: focusText,
    onDidFocusEditorText: (fn: () => void) => { listeners.focus = fn; },
    onDidBlurEditorText: (fn: () => void) => { listeners.blur = fn; },
  };
  return { editor, actions, focusText, listeners };
}

const monaco = { KeyCode: { Escape: 9 } };

function page() {
  document.body.innerHTML = `
    <button id="before">Before</button>
    <div id="editor"><textarea aria-label="code"></textarea><button id="inside">Find</button></div>
    <button id="off" disabled>Off</button>
    <a id="after" href="#x">After</a>`;
  for (const el of document.querySelectorAll("button, a, textarea")) el.getClientRects = () => [{}] as unknown as DOMRectList;
  return document.getElementById("editor")!;
}

describe("nextTabbable", () => {
  it("is the control after the editor, past disabled ones and its own", () => {
    expect(nextTabbable(page())?.id).toBe("after");
  });

  it("goes round to the first control of the dialog when the editor is last", () => {
    document.body.innerHTML = `<button id="out">Out</button><div role="dialog"><button id="first">First</button><div id="editor"></div></div>`;
    for (const el of document.querySelectorAll("button")) el.getClientRects = () => [{}] as unknown as DOMRectList;
    expect(nextTabbable(document.getElementById("editor")!)?.id).toBe("first");
  });
});

describe("leaveOnEscape", () => {
  it("binds Esc only while Monaco has no use for it", () => {
    const { editor, actions } = fakeEditor(page());
    leaveOnEscape(editor as never, monaco as never);
    expect(actions[0]?.keybindings).toEqual([9]);
    expect(actions[0]?.keybindingContext).toBe(LEAVE_WHEN);
    for (const key of ["editorTextFocus", "!suggestWidgetVisible", "!findWidgetVisible", "!editorHoverVisible", "!editorHasSelection"]) {
      expect(LEAVE_WHEN).toContain(key);
    }
  });

  it("moves the focus on, and Shift+Tab right after goes back into the editor", () => {
    const box = page();
    const { editor, actions, focusText } = fakeEditor(box);
    leaveOnEscape(editor as never, monaco as never);
    box.querySelector("textarea")!.focus();
    act(() => actions[0]!.run());
    const after = document.getElementById("after")!;
    expect(document.activeElement).toBe(after);
    // Shift goes down first, on its own.
    fireEvent.keyDown(after, { key: "Shift", shiftKey: true });
    const back = fireEvent.keyDown(after, { key: "Tab", shiftKey: true });
    expect(back).toBe(false);
    expect(focusText).toHaveBeenCalled();
    expect(document.activeElement).toBe(box.querySelector("textarea"));
  });

  it("lets Shift+Tab be after another key", () => {
    const box = page();
    const { editor, actions, focusText } = fakeEditor(box);
    leaveOnEscape(editor as never, monaco as never);
    act(() => actions[0]!.run());
    const after = document.getElementById("after")!;
    fireEvent.keyDown(after, { key: "a" });
    expect(fireEvent.keyDown(after, { key: "Tab", shiftKey: true })).toBe(true);
    expect(focusText).not.toHaveBeenCalled();
  });

  it("goes where the caller says, such as Validate", () => {
    const box = page();
    const { editor, actions } = fakeEditor(box);
    leaveOnEscape(editor as never, monaco as never, () => document.getElementById("before"));
    act(() => actions[0]!.run());
    expect(document.activeElement?.id).toBe("before");
  });
});

describe("useEditorKeys", () => {
  function Host() {
    const keys = useEditorKeys();
    return (
      <div>
        <button onClick={() => keys.mount(fake.editor as never, monaco as never)}>mount</button>
        {keys.hint}
      </div>
    );
  }
  let fake: ReturnType<typeof fakeEditor>;

  it("says how to leave while the editor has the focus, and describes its text box", () => {
    const box = page();
    fake = fakeEditor(box);
    render(<Host />);
    fireEvent.click(screen.getByText("mount"));
    const hint = screen.getByText(/Esc moves on to the next control/);
    expect(hint).toHaveClass("sr-only");
    expect(box.querySelector("textarea")!.getAttribute("aria-describedby")).toBe(hint.id);
    act(() => fake.listeners.focus!());
    expect(hint).not.toHaveClass("sr-only");
    expect(hint.textContent).toMatch(/Tab indents/);
    act(() => fake.listeners.blur!());
    expect(hint).toHaveClass("sr-only");
  });
});
