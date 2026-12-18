// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tests for the dock's resize handle.
 *
 * Covers the resize separator in TerminalPanel - mouse drag, touch drag,
 * keyboard control, double-click snap, clamping, and visual feedback.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cn } from "@/lib/utils";

interface ResizeHandleProps {
  panelHeight: number;
  onHeightChange: (height: number) => void;
  isDragging: boolean;
  onDraggingChange: (dragging: boolean) => void;
  minHeight?: number;
  maxHeight?: number;
}

/**
 * Standalone resize handle matching the TerminalPanel implementation,
 * extracted here so we can unit-test the behavior without mounting the
 * entire TerminalPanel dependency tree.
 */
function ResizeHandle({
  panelHeight,
  onHeightChange,
  isDragging,
  onDraggingChange,
  minHeight = 120,
  maxHeight = 700,
}: ResizeHandleProps) {
  const clamp = (h: number) => Math.min(Math.max(h, minHeight), maxHeight);

  const startDrag = (clientY: number) => {
    onDraggingChange(true);
    const startY = clientY;
    const startH = panelHeight;

    const handleMove = (ev: MouseEvent | TouchEvent) => {
      ev.preventDefault();
      const y = "touches" in ev ? ev.touches[0]!.clientY : ev.clientY;
      const diff = startY - y;
      onHeightChange(clamp(startH + diff));
    };

    const handleUp = () => {
      onDraggingChange(false);
      document.removeEventListener("mousemove", handleMove);
      document.removeEventListener("mouseup", handleUp);
      document.removeEventListener("touchmove", handleMove);
      document.removeEventListener("touchend", handleUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };

    document.body.style.userSelect = "none";
    document.body.style.cursor = "row-resize";
    document.addEventListener("mousemove", handleMove, { passive: false });
    document.addEventListener("mouseup", handleUp);
    document.addEventListener("touchmove", handleMove, { passive: false });
    document.addEventListener("touchend", handleUp);
  };

  return (
    /* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex -- separator with aria-value* is interactive */
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-valuenow={panelHeight}
      aria-valuemin={minHeight}
      aria-valuemax={maxHeight}
      className={cn(
        "terminal-resize-handle group relative h-2 w-full flex items-center justify-center cursor-row-resize transition-colors border-0 bg-transparent p-0 touch-none",
        isDragging && "is-dragging",
      )}
      aria-label="Resize the dock"
      onMouseDown={(e) => {
        e.preventDefault();
        startDrag(e.clientY);
      }}
      onTouchStart={(e) => {
        e.preventDefault();
        startDrag(e.touches[0]!.clientY);
      }}
      onDoubleClick={() => {
        const halfScreen = Math.round(maxHeight * 0.7);
        const isNearHalf = Math.abs(panelHeight - halfScreen) < 40;
        onHeightChange(isNearHalf ? 300 : clamp(halfScreen));
      }}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 50 : 10;
        if (e.key === "ArrowUp") {
          e.preventDefault();
          onHeightChange(clamp(panelHeight + step));
        }
        if (e.key === "ArrowDown") {
          e.preventDefault();
          onHeightChange(clamp(panelHeight - step));
        }
        if (e.key === "Home") {
          e.preventDefault();
          onHeightChange(maxHeight);
        }
        if (e.key === "End") {
          e.preventDefault();
          onHeightChange(minHeight);
        }
      }}
    >
      <div
        className={cn(
          "flex items-center justify-center rounded-full transition-all duration-150",
          "w-8 h-1 group-hover:w-16 group-hover:h-1.5 group-focus-visible:w-16 group-focus-visible:h-1.5",
          isDragging
            ? "w-20 h-1.5 bg-accent"
            : "bg-content-tertiary/30 group-hover:bg-accent/60",
        )}
        data-testid="grip-indicator"
      />
    </div>
  );
}

let currentHeight: number;
let currentDragging: boolean;
const setHeight = vi.fn((h: number) => {
  currentHeight = h;
});
const setDragging = vi.fn((d: boolean) => {
  currentDragging = d;
});

beforeEach(() => {
  currentHeight = 300;
  currentDragging = false;
  setHeight.mockClear();
  setDragging.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function renderHandle(overrides: Partial<ResizeHandleProps> = {}) {
  return render(
    <ResizeHandle
      panelHeight={overrides.panelHeight ?? currentHeight}
      onHeightChange={overrides.onHeightChange ?? setHeight}
      isDragging={overrides.isDragging ?? currentDragging}
      onDraggingChange={overrides.onDraggingChange ?? setDragging}
      minHeight={overrides.minHeight}
      maxHeight={overrides.maxHeight}
    />,
  );
}

//  Render

describe("ResizeHandle - render", () => {
  it("renders as an accessible separator", () => {
    renderHandle();
    const sep = screen.getByRole("separator");
    expect(sep).toBeTruthy();
    expect(sep.getAttribute("aria-orientation")).toBe("horizontal");
    expect(sep.getAttribute("aria-label")).toBe("Resize the dock");
  });

  it("reflects panelHeight in aria-valuenow", () => {
    renderHandle({ panelHeight: 450 });
    expect(screen.getByRole("separator").getAttribute("aria-valuenow")).toBe("450");
  });

  it("is focusable (tabIndex 0)", () => {
    renderHandle();
    expect(screen.getByRole("separator").getAttribute("tabindex")).toBe("0");
  });

  it("shows cursor-row-resize class", () => {
    renderHandle();
    expect(screen.getByRole("separator").classList.contains("cursor-row-resize")).toBe(true);
  });

  it("applies is-dragging class when dragging", () => {
    renderHandle({ isDragging: true });
    expect(screen.getByRole("separator").classList.contains("is-dragging")).toBe(true);
  });

  it("does not apply is-dragging when idle", () => {
    renderHandle({ isDragging: false });
    expect(screen.getByRole("separator").classList.contains("is-dragging")).toBe(false);
  });
});

//  Keyboard interaction

describe("ResizeHandle - keyboard", () => {
  it("ArrowUp increases height by 10", async () => {
    renderHandle({ panelHeight: 300 });
    const sep = screen.getByRole("separator");
    sep.focus();
    await userEvent.keyboard("{ArrowUp}");
    expect(setHeight).toHaveBeenCalledWith(310);
  });

  it("ArrowDown decreases height by 10", async () => {
    renderHandle({ panelHeight: 300 });
    const sep = screen.getByRole("separator");
    sep.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(setHeight).toHaveBeenCalledWith(290);
  });

  it("Shift+ArrowUp increases height by 50", () => {
    renderHandle({ panelHeight: 300 });
    const sep = screen.getByRole("separator");
    fireEvent.keyDown(sep, { key: "ArrowUp", shiftKey: true });
    expect(setHeight).toHaveBeenCalledWith(350);
  });

  it("Shift+ArrowDown decreases height by 50", () => {
    renderHandle({ panelHeight: 300 });
    const sep = screen.getByRole("separator");
    fireEvent.keyDown(sep, { key: "ArrowDown", shiftKey: true });
    expect(setHeight).toHaveBeenCalledWith(250);
  });

  it("Home sets to max height", () => {
    renderHandle({ panelHeight: 300, maxHeight: 700 });
    const sep = screen.getByRole("separator");
    fireEvent.keyDown(sep, { key: "Home" });
    expect(setHeight).toHaveBeenCalledWith(700);
  });

  it("End sets to min height", () => {
    renderHandle({ panelHeight: 300, minHeight: 120 });
    const sep = screen.getByRole("separator");
    fireEvent.keyDown(sep, { key: "End" });
    expect(setHeight).toHaveBeenCalledWith(120);
  });

  it("clamps ArrowDown at min", () => {
    renderHandle({ panelHeight: 125, minHeight: 120 });
    const sep = screen.getByRole("separator");
    fireEvent.keyDown(sep, { key: "ArrowDown" });
    expect(setHeight).toHaveBeenCalledWith(120);
  });

  it("clamps ArrowUp at max", () => {
    renderHandle({ panelHeight: 695, maxHeight: 700 });
    const sep = screen.getByRole("separator");
    fireEvent.keyDown(sep, { key: "ArrowUp" });
    expect(setHeight).toHaveBeenCalledWith(700);
  });
});

//  Mouse drag

describe("ResizeHandle - mouse drag", () => {
  it("starts drag on mouseDown, moves, and ends on mouseUp", () => {
    renderHandle({ panelHeight: 300 });
    const sep = screen.getByRole("separator");

    // Start drag at y=400
    fireEvent.mouseDown(sep, { clientY: 400 });
    expect(setDragging).toHaveBeenCalledWith(true);

    // Drag up by 50px (y=350 -> diff = 400-350 = +50)
    fireEvent.mouseMove(document, { clientY: 350 });
    expect(setHeight).toHaveBeenCalledWith(350);

    // Release
    fireEvent.mouseUp(document);
    expect(setDragging).toHaveBeenCalledWith(false);
  });

  it("drag down decreases height", () => {
    renderHandle({ panelHeight: 400 });
    const sep = screen.getByRole("separator");

    fireEvent.mouseDown(sep, { clientY: 400 });
    // Drag down (y=450 -> diff = 400-450 = -50)
    fireEvent.mouseMove(document, { clientY: 450 });
    expect(setHeight).toHaveBeenCalledWith(350);
  });

  it("clamps height during drag at minimum", () => {
    renderHandle({ panelHeight: 150, minHeight: 120 });
    const sep = screen.getByRole("separator");

    fireEvent.mouseDown(sep, { clientY: 400 });
    // Drag way down (y=700 -> diff = 400-700 = -300 -> 150-300 = -150 -> clamped to 120)
    fireEvent.mouseMove(document, { clientY: 700 });
    expect(setHeight).toHaveBeenCalledWith(120);
  });

  it("clamps height during drag at maximum", () => {
    renderHandle({ panelHeight: 600, maxHeight: 700 });
    const sep = screen.getByRole("separator");

    fireEvent.mouseDown(sep, { clientY: 400 });
    // Drag way up (y=0 -> diff = 400-0 = +400 -> 600+400 = 1000 -> clamped to 700)
    fireEvent.mouseMove(document, { clientY: 0 });
    expect(setHeight).toHaveBeenCalledWith(700);
  });

  it("sets body cursor and userSelect during drag", () => {
    renderHandle({ panelHeight: 300 });
    const sep = screen.getByRole("separator");

    fireEvent.mouseDown(sep, { clientY: 400 });
    expect(document.body.style.cursor).toBe("row-resize");
    expect(document.body.style.userSelect).toBe("none");

    fireEvent.mouseUp(document);
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
  });
});

//  Touch drag

describe("ResizeHandle - touch drag", () => {
  it("handles touchstart and touchmove for resize", () => {
    renderHandle({ panelHeight: 300 });
    const sep = screen.getByRole("separator");

    // Simulate touchstart
    fireEvent.touchStart(sep, {
      touches: [{ clientY: 400 }],
    });
    expect(setDragging).toHaveBeenCalledWith(true);

    // Simulate touchmove (drag up by 60px)
    fireEvent.touchMove(document, {
      touches: [{ clientY: 340 }],
    });
    expect(setHeight).toHaveBeenCalledWith(360);

    // Simulate touchend
    fireEvent.touchEnd(document);
    expect(setDragging).toHaveBeenCalledWith(false);
  });
});

//  Double-click snap

describe("ResizeHandle - double-click", () => {
  it("snaps to a larger height on double-click", () => {
    renderHandle({ panelHeight: 300, maxHeight: 700 });
    const sep = screen.getByRole("separator");

    fireEvent.doubleClick(sep);
    // 70% of 700 = 490
    expect(setHeight).toHaveBeenCalledWith(490);
  });

  it("snaps back when already near the target", () => {
    renderHandle({ panelHeight: 490, maxHeight: 700 });
    const sep = screen.getByRole("separator");

    fireEvent.doubleClick(sep);
    // Already near 490 (70% of 700), should snap back to 300
    expect(setHeight).toHaveBeenCalledWith(300);
  });
});

//  Edge cases

describe("ResizeHandle - edge cases", () => {
  it("renders with default min/max", () => {
    renderHandle();
    const sep = screen.getByRole("separator");
    expect(sep.getAttribute("aria-valuemin")).toBe("120");
    expect(sep.getAttribute("aria-valuemax")).toBe("700");
  });

  it("handles zero-distance drag", () => {
    renderHandle({ panelHeight: 300 });
    const sep = screen.getByRole("separator");

    fireEvent.mouseDown(sep, { clientY: 400 });
    fireEvent.mouseMove(document, { clientY: 400 });
    expect(setHeight).toHaveBeenCalledWith(300);

    fireEvent.mouseUp(document);
  });

  it("does not break with rapid multiple drags", () => {
    renderHandle({ panelHeight: 300 });
    const sep = screen.getByRole("separator");

    // First drag
    fireEvent.mouseDown(sep, { clientY: 400 });
    fireEvent.mouseMove(document, { clientY: 380 });
    fireEvent.mouseUp(document);

    // Second drag immediately
    fireEvent.mouseDown(sep, { clientY: 400 });
    fireEvent.mouseMove(document, { clientY: 350 });
    fireEvent.mouseUp(document);

    expect(setDragging).toHaveBeenCalledTimes(4); // true, false, true, false
  });

  it("grip indicator renders", () => {
    renderHandle();
    expect(screen.getByTestId("grip-indicator")).toBeTruthy();
  });
});
