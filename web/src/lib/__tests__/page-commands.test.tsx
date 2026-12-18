// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, render, renderHook } from "@testing-library/react";
import { Undo2 } from "lucide-react";
import { useId, useMemo } from "react";
import { describe, expect, it, vi } from "vitest";

import { type PageCommand, usePageCommand, usePageCommands } from "../page-commands";

function Offers({ label, on = true }: { label: string; on?: boolean }) {
  const id = useId();
  const command = useMemo<PageCommand | undefined>(() => (on ? { label, icon: Undo2, run: vi.fn() } : undefined), [label, on]);
  usePageCommand(id, command);
  return null;
}

describe("page commands", () => {
  it("lists what the mounted parts offer, while they offer it", () => {
    const { result } = renderHook(() => usePageCommands());
    expect(result.current).toEqual([]);
    const page = render(<><Offers label="Roll back" /><Offers label="Revert change" /></>);
    expect(result.current.map((c) => c.label)).toEqual(["Roll back", "Revert change"]);
    act(() => page.rerender(<><Offers label="Roll back" on={false} /><Offers label="Revert change" /></>));
    expect(result.current.map((c) => c.label)).toEqual(["Revert change"]);
    act(() => page.unmount());
    expect(result.current).toEqual([]);
  });
});
