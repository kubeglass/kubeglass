// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, render, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { clearOfUndo, placementFor, useToastPlacement } from "@/components/notifications/toastPlacement";

describe("placementFor", () => {
  it("leaves toasts where they are set to go when they fit beside the dialog", () => {
    expect(placementFor("bottom-right", { left: 400, right: 1040 }, 820, 1440, 900)).toEqual({ position: "bottom-right" });
  });

  it("puts them just above a wide dialog's buttons, on their side", () => {
    expect(placementFor("bottom-right", { left: 96, right: 1344 }, 820, 1440, 900)).toEqual({ position: "bottom-right", offset: { bottom: 88 }, mobileOffset: { bottom: 88 } });
    // From the top too: there they would sit on its close button.
    expect(placementFor("top-left", { left: 96, right: 1344 }, 700, 1440, 900)).toMatchObject({ position: "bottom-left", offset: { bottom: 208 } });
  });

  it("on a phone, where toasts take the width, always above the buttons", () => {
    expect(placementFor("bottom-right", { left: 16, right: 374 }, 600, 390, 844)).toMatchObject({ position: "bottom-right", mobileOffset: { bottom: 252 } });
  });
});

describe("useToastPlacement", () => {
  it("moves toasts while a dialog is open and puts them back when it closes", async () => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1440);
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(900);
    const { result } = renderHook(() => useToastPlacement("bottom-right"));
    expect(result.current).toEqual({ position: "bottom-right" });
    const dialog = render(
      <div role="dialog" aria-modal="true">
        <div data-dialog-footer=""><button type="button">Done</button></div>
      </div>,
    );
    const panel = dialog.getByRole("dialog");
    panel.getBoundingClientRect = () => ({ left: 96, right: 1344, top: 100, bottom: 860 }) as DOMRect;
    panel.getClientRects = () => [panel.getBoundingClientRect()] as unknown as DOMRectList;
    (panel.firstElementChild as HTMLElement).getBoundingClientRect = () => ({ top: 800 }) as DOMRect;
    await act(async () => { window.dispatchEvent(new Event("resize")); await new Promise((r) => requestAnimationFrame(r)); });
    expect(result.current).toMatchObject({ position: "bottom-right", offset: { bottom: 108 } });
    dialog.unmount();
    await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
    expect(result.current).toEqual({ position: "bottom-right" });
    vi.restoreAllMocks();
  });
});

// Another toast landed on the undo toast and covered its Undo button.
describe("clearOfUndo", () => {
  const stack = { left: 1064, right: 1424, top: 820 };

  it("puts toasts on the undo toasts' side above them", () => {
    expect(clearOfUndo({ position: "bottom-right" }, stack, 1440, 900)).toEqual({ position: "bottom-right", offset: { bottom: 88 }, mobileOffset: { bottom: 88 } });
  });

  it("leaves toasts that don't meet them alone: at the top, on the other side, or already higher", () => {
    expect(clearOfUndo({ position: "top-right" }, stack, 1440, 900)).toEqual({ position: "top-right" });
    expect(clearOfUndo({ position: "bottom-left" }, stack, 1440, 900)).toEqual({ position: "bottom-left" });
    expect(clearOfUndo({ position: "bottom-right", offset: { bottom: 200 }, mobileOffset: { bottom: 200 } }, stack, 1440, 900)).toMatchObject({ offset: { bottom: 200 } });
    expect(clearOfUndo({ position: "bottom-right" }, undefined, 1440, 900)).toEqual({ position: "bottom-right" });
  });

  it("on a phone, where toasts take the width, from either bottom corner", () => {
    expect(clearOfUndo({ position: "bottom-left" }, { left: 16, right: 374, top: 760 }, 390, 844)).toMatchObject({ mobileOffset: { bottom: 92 } });
  });
});

describe("useToastPlacement with undo toasts", () => {
  it("moves toasts above the undo toasts while there are some", async () => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1440);
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(900);
    const { result } = renderHook(() => useToastPlacement("bottom-right"));
    const undo = render(<div data-undo-stack=""><div>Deleted web-1</div></div>);
    const box = undo.container.querySelector<HTMLElement>("[data-undo-stack]")!;
    box.getBoundingClientRect = () => ({ left: 1064, right: 1424, top: 820, bottom: 884 }) as DOMRect;
    await act(async () => { window.dispatchEvent(new Event("resize")); await new Promise((r) => requestAnimationFrame(r)); });
    expect(result.current).toMatchObject({ position: "bottom-right", offset: { bottom: 88 } });
    undo.unmount();
    await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
    expect(result.current).toEqual({ position: "bottom-right" });
    vi.restoreAllMocks();
  });
});
