// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useCopyToClipboard } from "../ui/useCopyToClipboard";

// Mock navigator.clipboard
const mockWriteText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
  vi.useFakeTimers();
  // partial mock of clipboard API - navigator.clipboard is read-only but configurable
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: mockWriteText },
    writable: true,
    configurable: true,
  });
  mockWriteText.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// useCopyToClipboard
describe("useCopyToClipboard", () => {
  it("starts with copied = false", () => {
    const { result } = renderHook(() => useCopyToClipboard());
    expect(result.current.copied).toBe(false);
  });

  it("copy() calls navigator.clipboard.writeText", async () => {
    const { result } = renderHook(() => useCopyToClipboard());

    await act(async () => {
      await result.current.copy("hello");
    });

    expect(mockWriteText).toHaveBeenCalledWith("hello");
  });

  it("copy() returns true on success", async () => {
    const { result } = renderHook(() => useCopyToClipboard());

    let success = false;
    await act(async () => {
      success = await result.current.copy("text");
    });

    expect(success).toBe(true);
  });

  it("sets copied = true after successful copy", async () => {
    const { result } = renderHook(() => useCopyToClipboard());

    await act(async () => {
      await result.current.copy("text");
    });

    expect(result.current.copied).toBe(true);
  });

  it("resets copied to false after feedbackMs", async () => {
    const { result } = renderHook(() => useCopyToClipboard(1000));

    await act(async () => {
      await result.current.copy("text");
    });
    expect(result.current.copied).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.copied).toBe(false);
  });

  it("uses default feedbackMs of 1500", async () => {
    const { result } = renderHook(() => useCopyToClipboard());

    await act(async () => {
      await result.current.copy("text");
    });

    act(() => {
      vi.advanceTimersByTime(1499);
    });
    expect(result.current.copied).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.copied).toBe(false);
  });

  it("returns false when clipboard API fails", async () => {
    mockWriteText.mockRejectedValueOnce(new DOMException("Permission denied"));

    const { result } = renderHook(() => useCopyToClipboard());

    let success = true;
    await act(async () => {
      success = await result.current.copy("text");
    });

    expect(success).toBe(false);
    expect(result.current.copied).toBe(false);
  });

  it("cancels previous timer on rapid calls", async () => {
    const { result } = renderHook(() => useCopyToClipboard(1000));

    // First copy.
    await act(async () => {
      await result.current.copy("first");
    });

    // Advance 500ms (halfway through first timer).
    act(() => { vi.advanceTimersByTime(500); });

    // Second copy - should cancel first timer.
    await act(async () => {
      await result.current.copy("second");
    });

    // Advance 500ms - first timer's deadline has passed, but it was canceled.
    act(() => { vi.advanceTimersByTime(500); });
    expect(result.current.copied).toBe(true); // second timer still active

    // Advance remaining 500ms for second timer.
    act(() => { vi.advanceTimersByTime(500); });
    expect(result.current.copied).toBe(false);
  });

  it("cleans up timer on unmount", async () => {
    const { result, unmount } = renderHook(() => useCopyToClipboard(1000));

    await act(async () => {
      await result.current.copy("text");
    });

    unmount();

    // Advancing timers after unmount should not cause errors.
    act(() => { vi.advanceTimersByTime(1000); });
  });
});
