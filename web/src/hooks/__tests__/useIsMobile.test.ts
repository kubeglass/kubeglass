// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useIsMobile } from "../ui/useIsMobile";

// useIsMobile hook
// Note: The hook uses module-level MediaQueryList initialization which reads
// match state once at import time. In JSDOM, matchMedia always returns
// { matches: false } by default, so the hook returns false in tests.
// We verify the hook can be called and returns a boolean.
describe("useIsMobile", () => {
  it("returns a boolean value", () => {
    const { result } = renderHook(() => useIsMobile());
    expect(typeof result.current).toBe("boolean");
  });

  it("returns false in JSDOM (desktop-width environment)", () => {
    const { result } = renderHook(() => useIsMobile());
    expect(result.current).toBe(false);
  });
});
