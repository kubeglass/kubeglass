// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { canI, watch } = vi.hoisted(() => ({ canI: vi.fn(), watch: vi.fn() }));
vi.mock("@/hooks/security/useCanI", () => ({ useCanI: canI }));
vi.mock("../useResourceWatch", () => ({ useResourceWatch: watch }));

import { useAppWideWatches } from "../useAppWideWatches";

const enabled = (resource: string) => watch.mock.calls.filter((c) => c[0].resource === resource).at(-1)?.[0].enabled;

// A user who may read only some namespaces got app-wide watches the server
// couldn't list for, which kept the pages polling every 5 minutes.
describe("useAppWideWatches", () => {
  beforeEach(() => {
    canI.mockReset();
    watch.mockReset();
  });

  it("watches every pod and Deployment for a user who may list them everywhere", () => {
    canI.mockReturnValue(true);
    renderHook(() => useAppWideWatches(true));
    expect(canI).toHaveBeenCalledWith({ verb: "list", resource: "pods" });
    expect(canI).toHaveBeenCalledWith({ verb: "list", group: "apps", resource: "deployments" });
    expect(enabled("pods")).toBe(true);
    expect(enabled("deployments")).toBe(true);
  });

  it("doesn't for one who may not, or until the answer comes", () => {
    canI.mockImplementation((check: { resource: string } | null) => (check?.resource === "pods" ? false : undefined));
    renderHook(() => useAppWideWatches(true));
    expect(enabled("pods")).toBe(false);
    expect(enabled("deployments")).toBe(false);
  });

  it("asks nothing before the tab's cluster is known", () => {
    canI.mockReturnValue(undefined);
    renderHook(() => useAppWideWatches(false));
    expect(canI).toHaveBeenCalledWith(null);
    expect(enabled("pods")).toBe(false);
  });
});
