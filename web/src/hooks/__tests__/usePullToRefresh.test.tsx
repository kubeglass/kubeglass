// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { usePullToRefresh } from "../ui/usePullToRefresh";

function TestHarness({ onRefresh }: { onRefresh: () => Promise<void> }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { pullDistance, refreshing } = usePullToRefresh(scrollRef, onRefresh);

  return (
    <>
      <div ref={scrollRef} data-testid="scroll-host">
        {/* A list that scrolls inside the page, as DataList does. */}
        <div data-testid="inner-list" style={{ overflowY: "auto" }}>
          <div data-testid="inner-row">row</div>
        </div>
        <div className="monaco-editor">
          <div data-testid="editor-line">line</div>
        </div>
      </div>
      <output data-testid="pull-distance">{pullDistance}</output>
      <output data-testid="refreshing-state">{String(refreshing)}</output>
    </>
  );
}

describe("usePullToRefresh", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
      matches: query === "(pointer: coarse)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("refreshes after pulling past the threshold", async () => {
    let resolveRefresh: (() => void) | undefined;
    const onRefresh = vi.fn(() => new Promise<void>((resolve) => {
      resolveRefresh = resolve;
    }));

    render(<TestHarness onRefresh={onRefresh} />);
    const scrollHost = screen.getByTestId("scroll-host");
    scrollHost.scrollTop = 0;

    fireEvent.touchStart(scrollHost, { touches: [{ clientY: 100 }] });
    fireEvent.touchMove(scrollHost, { touches: [{ clientY: 320 }] });

    expect(Number(screen.getByTestId("pull-distance").textContent)).toBeGreaterThan(0);

    fireEvent.touchEnd(scrollHost);

    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId("refreshing-state").textContent).toBe("true"));

    await act(async () => {
      resolveRefresh?.();
    });

    await waitFor(() => expect(screen.getByTestId("refreshing-state").textContent).toBe("false"));
    expect(screen.getByTestId("pull-distance").textContent).toBe("0");
  });

  function scrolledList(scrollTop: number): HTMLElement {
    const list = screen.getByTestId("inner-list");
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 500 });
    list.scrollTop = scrollTop;
    return list;
  }

  it("leaves a swipe down to a list that is scrolled down, which scrolls back up", async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    render(<TestHarness onRefresh={onRefresh} />);
    scrolledList(300);
    const row = screen.getByTestId("inner-row");

    fireEvent.touchStart(row, { touches: [{ clientY: 100 }] });
    const moved = fireEvent.touchMove(row, { touches: [{ clientY: 320 }] });
    fireEvent.touchEnd(row);

    expect(moved).toBe(true); // not prevented: the list scrolls
    expect(screen.getByTestId("pull-distance").textContent).toBe("0");
    await act(async () => {});
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("stops a pull once the list under the finger has scrolled away from its top", async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    render(<TestHarness onRefresh={onRefresh} />);
    const list = scrolledList(0);
    const row = screen.getByTestId("inner-row");

    fireEvent.touchStart(row, { touches: [{ clientY: 100 }] });
    // The finger goes up first, scrolling the list down, then comes back down.
    fireEvent.touchMove(row, { touches: [{ clientY: 40 }] });
    list.scrollTop = 200;
    const moved = fireEvent.touchMove(row, { touches: [{ clientY: 320 }] });
    fireEvent.touchEnd(row);

    expect(moved).toBe(true);
    await act(async () => {});
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("refreshes from a list that is at its top", async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    render(<TestHarness onRefresh={onRefresh} />);
    scrolledList(0);
    const row = screen.getByTestId("inner-row");

    fireEvent.touchStart(row, { touches: [{ clientY: 100 }] });
    const moved = fireEvent.touchMove(row, { touches: [{ clientY: 320 }] });
    fireEvent.touchEnd(row);

    expect(moved).toBe(false);
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
  });

  it("leaves a swipe in the editor to the editor", async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    render(<TestHarness onRefresh={onRefresh} />);
    const line = screen.getByTestId("editor-line");

    fireEvent.touchStart(line, { touches: [{ clientY: 100 }] });
    fireEvent.touchMove(line, { touches: [{ clientY: 320 }] });
    fireEvent.touchEnd(line);

    expect(screen.getByTestId("pull-distance").textContent).toBe("0");
    await act(async () => {});
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("does not refresh when the pull stays below the threshold", async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined);

    render(<TestHarness onRefresh={onRefresh} />);
    const scrollHost = screen.getByTestId("scroll-host");
    scrollHost.scrollTop = 0;

    fireEvent.touchStart(scrollHost, { touches: [{ clientY: 100 }] });
    fireEvent.touchMove(scrollHost, { touches: [{ clientY: 150 }] });
    fireEvent.touchEnd(scrollHost);

    await waitFor(() => {
      expect(onRefresh).not.toHaveBeenCalled();
      expect(screen.getByTestId("pull-distance").textContent).toBe("0");
      expect(screen.getByTestId("refreshing-state").textContent).toBe("false");
    });
  });
});