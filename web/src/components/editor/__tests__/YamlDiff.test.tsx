// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const diff = vi.hoisted(() => ({
  changes: null as null | { modifiedStartLineNumber: number; modifiedEndLineNumber: number }[],
  update: undefined as undefined | (() => void),
  reveal: vi.fn(),
  setPosition: vi.fn(),
}));

vi.mock("@/components/editor/lazyMonaco", () => ({
  DiffEditor: ({ onMount }: { onMount: (editor: unknown) => void }) => {
    onMount({
      getLineChanges: () => diff.changes,
      onDidUpdateDiff: (cb: () => void) => { diff.update = cb; return { dispose() {} }; },
      getModifiedEditor: () => ({ revealLineInCenter: diff.reveal, setPosition: diff.setPosition }),
    });
    return <div data-testid="diff" />;
  },
}));

import { YamlDiff } from "../YamlDiff";

describe("YamlDiff", () => {
  it("says it is comparing until the diff is worked out, then shows the first change", () => {
    render(<YamlDiff original="a: 1" modified="a: 2" />);
    expect(screen.getByRole("status").textContent).toBe("Comparing…");
    diff.changes = [{ modifiedStartLineNumber: 42, modifiedEndLineNumber: 43 }, { modifiedStartLineNumber: 80, modifiedEndLineNumber: 80 }];
    act(() => diff.update?.());
    expect(screen.queryByRole("status")).toBeNull();
    expect(diff.reveal).toHaveBeenCalledWith(42);
    expect(diff.setPosition).toHaveBeenCalledWith({ lineNumber: 42, column: 1 });
  });
});
