// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { hasNoShell, markNoShell, useKnownNoShell } from "../no-shell";

describe("no-shell memory", () => {
  it("remembers a container by cluster, namespace and pod, and tells hooks", () => {
    const { result } = renderHook(() => useKnownNoShell("a", "shop", "web-1", "app"));
    expect(result.current).toBe(false);
    act(() => markNoShell("a", "shop", "web-1", "app"));
    expect(result.current).toBe(true);
    expect(hasNoShell("b", "shop", "web-1", "app")).toBe(false);
    expect(hasNoShell("a", "shop", "web-2", "app")).toBe(false);
    expect(renderHook(() => useKnownNoShell("a", "shop", "web-1", undefined)).result.current).toBe(false);
  });
});
