// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it } from "vitest";

import { useTabFocusKept } from "../useTabFocusKept";

function Tabs({ tab }: { tab: "overview" | "yaml" }) {
  const panel = useRef<HTMLDivElement>(null);
  useTabFocusKept(panel, tab);
  return (
    <>
      <div role="tablist">
        {(["overview", "yaml"] as const).map((id) => <button key={id} type="button" role="tab" id={`tab-${id}`} aria-selected={tab === id}>{id}</button>)}
      </div>
      <div ref={panel} role="tabpanel">{tab === "overview" ? <button type="button">Edit labels</button> : <p>yaml</p>}</div>
      <button type="button">Elsewhere</button>
    </>
  );
}

describe("useTabFocusKept", () => {
  // In a list's side pane, y switched the tab under a focused button and the focus fell to the page.
  it("gives the focus to the new tab when what had it in the old tab's panel went", () => {
    const { rerender } = render(<Tabs tab="overview" />);
    act(() => screen.getByRole("button", { name: "Edit labels" }).focus());
    rerender(<Tabs tab="yaml" />);
    expect(screen.getByRole("tab", { name: "yaml" })).toHaveFocus();
  });

  it("leaves the focus where it is when it wasn't in the panel", () => {
    const { rerender } = render(<Tabs tab="overview" />);
    act(() => screen.getByRole("button", { name: "Elsewhere" }).focus());
    rerender(<Tabs tab="yaml" />);
    expect(screen.getByRole("button", { name: "Elsewhere" })).toHaveFocus();
  });
});
