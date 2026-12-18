// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Every method a no-op that returns something to dispose; the ones the reveal uses are spies. */
const stub = <T extends object>(own: T) => new Proxy(own, { get: (t, k) => (k in t ? t[k as keyof T] : () => ({ dispose() {} })) });
const editor = vi.hoisted(() => ({ revealLineInCenter: vi.fn(), setPosition: vi.fn(), focus: vi.fn(), getModel: () => null, getDomNode: () => null }));
const monaco = vi.hoisted((): { onChange?: (v: string) => void } => ({}));
vi.mock("@/components/editor/lazyMonaco", () => ({
  // As Monaco's: onMount once, when the editor is made.
  MonacoEditor: ({ onMount, onChange }: { onMount: (e: unknown, m: unknown) => void; onChange: (v: string) => void }) => {
    const mount = useRef(onMount);
    useEffect(() => mount.current(stub(editor), stub({ editor: stub({}), MarkerSeverity: {}, KeyCode: {}, KeyMod: {} })), []);
    monaco.onChange = onChange;
    return <div data-testid="monaco" />;
  },
  DiffEditor: () => null,
}));

import { YamlEditor } from "../YamlEditor";

beforeEach(() => {
  vi.clearAllMocks();
});

// Nothing could move the editor to a line: the outline's and the reference chips' lines went nowhere.
describe("YamlEditor's reveal", () => {
  it("shows a line asked for in the middle, puts the caret there and takes the focus", async () => {
    const view = render(<YamlEditor value={"a: 1\nb: 2\n"} />);
    await vi.waitFor(() => expect(editor.revealLineInCenter).not.toHaveBeenCalled());
    view.rerender(<YamlEditor value={"a: 1\nb: 2\n"} revealRequest={{ line: 2, n: 1 }} />);
    await vi.waitFor(() => expect(editor.revealLineInCenter).toHaveBeenCalledWith(2));
    expect(editor.setPosition).toHaveBeenCalledWith({ lineNumber: 2, column: 1 });
    expect(editor.focus).toHaveBeenCalled();
  });

  // Closing Diff moved the editor back to the outline's last line and took the focus.
  it("doesn't go back to the last line asked for when the diff closes", async () => {
    const view = render(<YamlEditor value={"a: 1\nb: 2\n"} originalValue={"a: 1\n"} />);
    view.rerender(<YamlEditor value={"a: 1\nb: 2\n"} originalValue={"a: 1\n"} revealRequest={{ line: 2, n: 1 }} />);
    await vi.waitFor(() => expect(editor.revealLineInCenter).toHaveBeenCalledWith(2));
    vi.clearAllMocks();
    fireEvent.click(screen.getByRole("button", { name: "Show diff view" }));
    expect(screen.queryByTestId("monaco")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Hide diff view" }));
    expect(await screen.findByTestId("monaco")).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 20));
    expect(editor.revealLineInCenter).not.toHaveBeenCalled();
    expect(editor.setPosition).not.toHaveBeenCalled();
    // A new request still goes.
    view.rerender(<YamlEditor value={"a: 1\nb: 2\n"} originalValue={"a: 1\n"} revealRequest={{ line: 1, n: 2 }} />);
    await vi.waitFor(() => expect(editor.revealLineInCenter).toHaveBeenCalledWith(1));
  });
});

// Each key in the editor rendered the whole detail page again.
describe("YamlEditor's onTextChange", () => {
  it("says the text once the typing pauses, not at each key", () => {
    vi.useFakeTimers();
    try {
      const told = vi.fn();
      render(<YamlEditor value={"a: 1\n"} onTextChange={told} />);
      act(() => { vi.advanceTimersByTime(1000); });
      expect(told.mock.calls).toEqual([["a: 1\n"]]);
      told.mockClear();
      for (const v of ["a: 12\n", "a: 123\n", "a: 1234\n"]) {
        act(() => { monaco.onChange?.(v); });
        act(() => { vi.advanceTimersByTime(50); });
      }
      expect(told).not.toHaveBeenCalled();
      act(() => { vi.advanceTimersByTime(1000); });
      expect(told.mock.calls).toEqual([["a: 1234\n"]]);
    } finally {
      vi.useRealTimers();
    }
  });
});
