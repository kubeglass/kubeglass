// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tests for the ResizeDivider split-pane resize component.
 *
 * Covers the stale-closure fix (onDragRef pattern), mouse drag,
 * touch drag, orientation, and visual feedback.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { useCallback, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useLatest } from "@/hooks/useLatest";
import { cn } from "@/lib/utils";

function ResizeDivider({ orientation, onDrag }: { orientation: "horizontal" | "vertical"; onDrag: (delta: number) => void }) {
  const [active, setActive] = useState(false);
  const lastPos = useRef(0);
  const onDragRef = useLatest(onDrag);

  const startDrag = useCallback(
    (clientPos: number) => {
      setActive(true);
      lastPos.current = clientPos;
      document.body.style.userSelect = "none";
      document.body.style.cursor = orientation === "vertical" ? "col-resize" : "row-resize";

      const handleMove = (ev: MouseEvent | TouchEvent) => {
        const pos = "touches" in ev
          ? (orientation === "vertical" ? ev.touches[0]!.clientX : ev.touches[0]!.clientY)
          : (orientation === "vertical" ? ev.clientX : ev.clientY);
        const delta = pos - lastPos.current;
        lastPos.current = pos;
        onDragRef.current(delta);
      };

      const handleUp = () => {
        setActive(false);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        document.removeEventListener("mousemove", handleMove);
        document.removeEventListener("mouseup", handleUp);
        document.removeEventListener("touchmove", handleMove);
        document.removeEventListener("touchend", handleUp);
      };

      document.addEventListener("mousemove", handleMove);
      document.addEventListener("mouseup", handleUp);
      document.addEventListener("touchmove", handleMove, { passive: false });
      document.addEventListener("touchend", handleUp);
    },
    [orientation, onDragRef]
  );

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      startDrag(orientation === "vertical" ? e.clientX : e.clientY);
    },
    [orientation, startDrag]
  );

  const handleTouchStart = useCallback(
    (e: React.TouchEvent) => {
      e.preventDefault();
      startDrag(orientation === "vertical" ? e.touches[0]!.clientX : e.touches[0]!.clientY);
    },
    [orientation, startDrag]
  );

  const isVert = orientation === "vertical";

  return (
    <button
      type="button"
      className={cn(
        "relative flex items-center justify-center shrink-0 z-10 group border-0 bg-transparent p-0 touch-none",
        isVert ? "w-1 cursor-col-resize" : "h-1 cursor-row-resize"
      )}
      onMouseDown={handleMouseDown}
      onTouchStart={handleTouchStart}
      aria-label={isVert ? "Resize panes horizontally" : "Resize panes vertically"}
      data-testid="divider"
    >
      <div className={cn("absolute", isVert ? "inset-y-0 -left-1 -right-1" : "inset-x-0 -top-1 -bottom-1")} />
      <div
        className={cn(
          "transition-colors duration-150 rounded-full",
          isVert ? "w-px h-full" : "h-px w-full",
          active ? "bg-accent" : "bg-border group-hover:bg-accent/60"
        )}
      />
    </button>
  );
}

let onDragSpy: ReturnType<typeof vi.fn<(delta: number) => void>>;

beforeEach(() => {
  onDragSpy = vi.fn<(delta: number) => void>();
});

afterEach(() => {
  vi.restoreAllMocks();
});

//  Render & orientation

describe("ResizeDivider - render", () => {
  it("renders as a button", () => {
    render(<ResizeDivider orientation="vertical" onDrag={onDragSpy} />);
    expect(screen.getByRole("button")).toBeTruthy();
  });

  it("vertical: col-resize cursor and aria-label", () => {
    render(<ResizeDivider orientation="vertical" onDrag={onDragSpy} />);
    const btn = screen.getByRole("button");
    expect(btn.classList.contains("cursor-col-resize")).toBe(true);
    expect(btn.getAttribute("aria-label")).toBe("Resize panes horizontally");
  });

  it("horizontal: row-resize cursor and aria-label", () => {
    render(<ResizeDivider orientation="horizontal" onDrag={onDragSpy} />);
    const btn = screen.getByRole("button");
    expect(btn.classList.contains("cursor-row-resize")).toBe(true);
    expect(btn.getAttribute("aria-label")).toBe("Resize panes vertically");
  });
});

//  Mouse drag - vertical

describe("ResizeDivider - vertical mouse drag", () => {
  it("calls onDrag with delta on horizontal mouse movement", () => {
    render(<ResizeDivider orientation="vertical" onDrag={onDragSpy} />);
    const btn = screen.getByRole("button");

    fireEvent.mouseDown(btn, { clientX: 500 });
    // Move right by 30px
    fireEvent.mouseMove(document, { clientX: 530 });
    expect(onDragSpy).toHaveBeenCalledWith(30);

    fireEvent.mouseUp(document);
  });

  it("sends incremental deltas", () => {
    render(<ResizeDivider orientation="vertical" onDrag={onDragSpy} />);
    const btn = screen.getByRole("button");

    fireEvent.mouseDown(btn, { clientX: 500 });
    fireEvent.mouseMove(document, { clientX: 520 }); // +20
    fireEvent.mouseMove(document, { clientX: 510 }); // -10
    fireEvent.mouseMove(document, { clientX: 540 }); // +30
    fireEvent.mouseUp(document);

    expect(onDragSpy).toHaveBeenNthCalledWith(1, 20);
    expect(onDragSpy).toHaveBeenNthCalledWith(2, -10);
    expect(onDragSpy).toHaveBeenNthCalledWith(3, 30);
  });

  it("sets body cursor to col-resize during drag", () => {
    render(<ResizeDivider orientation="vertical" onDrag={onDragSpy} />);
    const btn = screen.getByRole("button");

    fireEvent.mouseDown(btn, { clientX: 500 });
    expect(document.body.style.cursor).toBe("col-resize");
    expect(document.body.style.userSelect).toBe("none");

    fireEvent.mouseUp(document);
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
  });
});

//  Mouse drag - horizontal

describe("ResizeDivider - horizontal mouse drag", () => {
  it("calls onDrag with delta on vertical mouse movement", () => {
    render(<ResizeDivider orientation="horizontal" onDrag={onDragSpy} />);
    const btn = screen.getByRole("button");

    fireEvent.mouseDown(btn, { clientY: 400 });
    // Move down by 20px
    fireEvent.mouseMove(document, { clientY: 420 });
    expect(onDragSpy).toHaveBeenCalledWith(20);

    fireEvent.mouseUp(document);
  });

  it("sets body cursor to row-resize during drag", () => {
    render(<ResizeDivider orientation="horizontal" onDrag={onDragSpy} />);
    const btn = screen.getByRole("button");

    fireEvent.mouseDown(btn, { clientY: 400 });
    expect(document.body.style.cursor).toBe("row-resize");

    fireEvent.mouseUp(document);
    expect(document.body.style.cursor).toBe("");
  });
});

//  Touch drag

describe("ResizeDivider - touch drag", () => {
  it("vertical touch drag sends delta", () => {
    render(<ResizeDivider orientation="vertical" onDrag={onDragSpy} />);
    const btn = screen.getByRole("button");

    fireEvent.touchStart(btn, { touches: [{ clientX: 500, clientY: 300 }] });
    fireEvent.touchMove(document, { touches: [{ clientX: 530, clientY: 300 }] });
    expect(onDragSpy).toHaveBeenCalledWith(30);

    fireEvent.touchEnd(document);
  });

  it("horizontal touch drag sends delta", () => {
    render(<ResizeDivider orientation="horizontal" onDrag={onDragSpy} />);
    const btn = screen.getByRole("button");

    fireEvent.touchStart(btn, { touches: [{ clientX: 300, clientY: 400 }] });
    fireEvent.touchMove(document, { touches: [{ clientX: 300, clientY: 420 }] });
    expect(onDragSpy).toHaveBeenCalledWith(20);

    fireEvent.touchEnd(document);
  });
});

//  Stale closure: onDragRef always uses latest callback

describe("ResizeDivider - stale closure fix", () => {
  it("uses the latest onDrag callback even after re-render", () => {
    const firstDrag = vi.fn<(delta: number) => void>();
    const secondDrag = vi.fn<(delta: number) => void>();

    const { rerender } = render(
      <ResizeDivider orientation="vertical" onDrag={firstDrag} />
    );

    const btn = screen.getByRole("button");

    // Start drag with firstDrag
    fireEvent.mouseDown(btn, { clientX: 500 });
    fireEvent.mouseMove(document, { clientX: 520 });
    expect(firstDrag).toHaveBeenCalledWith(20);

    // Re-render with new onDrag (simulating parent state change)
    rerender(<ResizeDivider orientation="vertical" onDrag={secondDrag} />);

    // Continue dragging - should now use secondDrag
    fireEvent.mouseMove(document, { clientX: 540 });
    expect(secondDrag).toHaveBeenCalledWith(20);
    expect(firstDrag).toHaveBeenCalledTimes(1); // First drag was only called once

    fireEvent.mouseUp(document);
  });
});

//  Edge cases

describe("ResizeDivider - edge cases", () => {
  it("handles zero-distance drag", () => {
    render(<ResizeDivider orientation="vertical" onDrag={onDragSpy} />);
    const btn = screen.getByRole("button");

    fireEvent.mouseDown(btn, { clientX: 500 });
    fireEvent.mouseMove(document, { clientX: 500 });
    expect(onDragSpy).toHaveBeenCalledWith(0);

    fireEvent.mouseUp(document);
  });

  it("cleans up listeners on mouseUp", () => {
    render(<ResizeDivider orientation="vertical" onDrag={onDragSpy} />);
    const btn = screen.getByRole("button");

    fireEvent.mouseDown(btn, { clientX: 500 });
    fireEvent.mouseUp(document);

    // Further movements should not trigger onDrag
    onDragSpy.mockClear();
    fireEvent.mouseMove(document, { clientX: 600 });
    expect(onDragSpy).not.toHaveBeenCalled();
  });

  it("does not break with rapid sequential drags", () => {
    render(<ResizeDivider orientation="vertical" onDrag={onDragSpy} />);
    const btn = screen.getByRole("button");

    fireEvent.mouseDown(btn, { clientX: 500 });
    fireEvent.mouseMove(document, { clientX: 520 });
    fireEvent.mouseUp(document);

    fireEvent.mouseDown(btn, { clientX: 500 });
    fireEvent.mouseMove(document, { clientX: 480 });
    fireEvent.mouseUp(document);

    expect(onDragSpy).toHaveBeenNthCalledWith(1, 20);
    expect(onDragSpy).toHaveBeenNthCalledWith(2, -20);
  });
});
