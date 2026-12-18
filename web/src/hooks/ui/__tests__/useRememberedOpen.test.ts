// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useRememberedOpen } from "../useRememberedOpen";

describe("useRememberedOpen", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it("starts closed, remembers it open, and forgets it when closed again", () => {
    const a = renderHook(() => useRememberedOpen("kg.test.part"));
    expect(a.result.current[0]).toBe(false);
    act(() => a.result.current[1](true));
    expect(a.result.current[0]).toBe(true);
    expect(localStorage.getItem("kg.test.part")).toBe("open");
    act(() => a.result.current[1](false));
    expect(localStorage.getItem("kg.test.part")).toBeNull();
  });

  it("keeps every component with the key in step", () => {
    const a = renderHook(() => useRememberedOpen("kg.test.part"));
    const b = renderHook(() => useRememberedOpen("kg.test.part"));
    const other = renderHook(() => useRememberedOpen("kg.test.other"));
    act(() => a.result.current[1](true));
    expect(b.result.current[0]).toBe(true);
    expect(other.result.current[0]).toBe(false);
  });

  it("still opens and closes when the browser won't store the choice", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    const a = renderHook(() => useRememberedOpen("kg.test.blocked"));
    const b = renderHook(() => useRememberedOpen("kg.test.blocked"));
    act(() => a.result.current[1](true));
    expect(a.result.current[0]).toBe(true);
    expect(b.result.current[0]).toBe(true);
    act(() => a.result.current[1](false));
    expect(a.result.current[0]).toBe(false);
  });
});
