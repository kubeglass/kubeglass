// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useFocusTrap } from "../useFocusTrap";

// Helper - create a container with focusable elements
function createContainer(...elements: HTMLElement[]): HTMLDivElement {
  const container = document.createElement("div");
  for (const el of elements) {
    container.appendChild(el);
  }
  document.body.appendChild(container);
  return container;
}

function makeButton(label: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.textContent = label;
  // jsdom doesn't implement getClientRects with real geometry; stub it so
  // the hook's visibility filter includes the element.
  btn.getClientRects = () => [{}] as unknown as DOMRectList;
  return btn;
}

afterEach(() => {
  document.body.innerHTML = "";
});

// useFocusTrap
describe("useFocusTrap", () => {
  it("returns a ref object", () => {
    const { result } = renderHook(() => useFocusTrap(false));
    expect(result.current).toHaveProperty("current");
  });

  it("does not trap focus when active=false (early return branch)", () => {
    const outside = makeButton("outside");
    document.body.appendChild(outside);
    outside.focus();

    const container = createContainer(makeButton("inside"));

    const { result } = renderHook(
      ({ active }: { active: boolean }) => useFocusTrap(active),
      { initialProps: { active: false } },
    );

    // Mutate the ref and re-render with active=false to trigger effect
    (result.current as { current: HTMLDivElement | null }).current = container;
    // Effect sees active=false -> early return, focus unchanged
    expect(document.activeElement).toBe(outside);
  });

  it("no-ops when containerRef.current is null", () => {
    // Render with active=true but never assign a container to the ref
    const { result } = renderHook(() => useFocusTrap(true));
    // ref.current is null, effect returns early
    expect(result.current.current).toBeNull();
  });

  it("keeps the focus on a field that already has it (autoFocus)", () => {
    const close = makeButton("close");
    const field = document.createElement("input");
    field.getClientRects = () => [{}] as unknown as DOMRectList;
    const container = createContainer(close, field);
    field.focus();

    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useFocusTrap(active),
      { initialProps: { active: false } },
    );
    (result.current as { current: HTMLDivElement | null }).current = container;
    rerender({ active: true });

    expect(document.activeElement).toBe(field);
  });

  it("auto-focuses first focusable child via the hook effect", () => {
    const btn1 = makeButton("first");
    const btn2 = makeButton("second");
    const container = createContainer(btn1, btn2);

    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useFocusTrap(active),
      { initialProps: { active: false } },
    );

    // Assign container to ref, then activate to trigger effect
    (result.current as { current: HTMLDivElement | null }).current = container;
    rerender({ active: true });

    expect(document.activeElement).toBe(btn1);
  });

  it("sets tabindex=-1 on container when no focusable children", () => {
    const container = document.createElement("div");
    container.innerHTML = "<p>No focusable elements</p>";
    document.body.appendChild(container);

    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useFocusTrap<HTMLDivElement>(active),
      { initialProps: { active: false } },
    );

    (result.current as { current: HTMLDivElement | null }).current = container;
    rerender({ active: true });

    expect(container.getAttribute("tabindex")).toBe("-1");
  });

  it("ignores non-Tab keydown events", () => {
    const btn1 = makeButton("a");
    const container = createContainer(btn1);

    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useFocusTrap(active),
      { initialProps: { active: false } },
    );

    (result.current as { current: HTMLDivElement | null }).current = container;
    rerender({ active: true });

    btn1.focus();
    act(() => {
      container.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    // Focus stays on btn1 - Enter was ignored
    expect(document.activeElement).toBe(btn1);
  });

  it("Tab on last element wraps to first", () => {
    const btn1 = makeButton("first");
    const btn2 = makeButton("last");
    const container = createContainer(btn1, btn2);

    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useFocusTrap(active),
      { initialProps: { active: false } },
    );

    (result.current as { current: HTMLDivElement | null }).current = container;
    rerender({ active: true });

    btn2.focus();
    act(() => {
      container.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    });

    expect(document.activeElement).toBe(btn1);
  });

  it("Shift+Tab on first element wraps to last", () => {
    const btn1 = makeButton("first");
    const btn2 = makeButton("last");
    const container = createContainer(btn1, btn2);

    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useFocusTrap(active),
      { initialProps: { active: false } },
    );

    (result.current as { current: HTMLDivElement | null }).current = container;
    rerender({ active: true });

    btn1.focus();
    act(() => {
      container.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }),
      );
    });

    expect(document.activeElement).toBe(btn2);
  });

  // Mid-list too the trap moves the focus itself: Safari's own Tab skips
  // buttons, and from a dialog's field went on to the page behind.
  it("Tab mid-list moves to the next element itself", () => {
    const btn1 = makeButton("first");
    const btn2 = makeButton("mid");
    const btn3 = makeButton("last");
    const container = createContainer(btn1, btn2, btn3);

    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useFocusTrap(active),
      { initialProps: { active: false } },
    );

    (result.current as { current: HTMLDivElement | null }).current = container;
    rerender({ active: true });

    btn2.focus();
    const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true });
    const spy = vi.spyOn(event, "preventDefault");
    act(() => {
      container.dispatchEvent(event);
    });

    expect(spy).toHaveBeenCalled();
    expect(document.activeElement).toBe(btn3);
  });

  it("Shift+Tab mid-list moves to the previous element itself", () => {
    const btn1 = makeButton("first");
    const btn2 = makeButton("mid");
    const btn3 = makeButton("last");
    const container = createContainer(btn1, btn2, btn3);

    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useFocusTrap(active),
      { initialProps: { active: false } },
    );

    (result.current as { current: HTMLDivElement | null }).current = container;
    rerender({ active: true });

    btn2.focus();
    const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true });
    const spy = vi.spyOn(event, "preventDefault");
    act(() => {
      container.dispatchEvent(event);
    });

    expect(spy).toHaveBeenCalled();
    expect(document.activeElement).toBe(btn1);
  });

  it("Tab with 0 focusable elements is a no-op", () => {
    const container = document.createElement("div");
    container.innerHTML = "<p>Empty</p>";
    document.body.appendChild(container);

    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useFocusTrap<HTMLDivElement>(active),
      { initialProps: { active: false } },
    );

    (result.current as { current: HTMLDivElement | null }).current = container;
    rerender({ active: true });

    act(() => {
      container.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    });

    // No crash, no focus change
  });

  it("restores previous focus when deactivated", () => {
    const outside = makeButton("outside");
    document.body.appendChild(outside);
    outside.focus();

    const inside = makeButton("inside");
    const container = createContainer(inside);

    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useFocusTrap(active),
      { initialProps: { active: false } },
    );

    (result.current as { current: HTMLDivElement | null }).current = container;

    // Activate - saves previous focus (outside), focuses inside
    rerender({ active: true });
    expect(document.activeElement).toBe(inside);

    // Deactivate - cleanup should restore focus to outside
    rerender({ active: false });
    expect(document.activeElement).toBe(outside);
  });
});
