// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

// Mutable store state so tests can change activeWatchResources
const _storeState = vi.hoisted(() => ({
  activeWatchResources: new Set<string>(),
  pollSpeedMultiplier: 1,
  isRefreshPaused: false,
}));

// Mock the appStore before importing the module under test, because
// polling.ts imports useAppStore which runs DOM side-effects.
vi.mock("@/stores/appStore", () => ({
  useAppStore: Object.assign(
    // When used as useAppStore(selector), call selector with current state
    (selector: (s: typeof _storeState) => unknown) => selector(_storeState),
    {
      getState: () => _storeState,
      subscribe: () => () => {},
      getInitialState: () => ({}),
      setState: () => {},
    },
  ),
}));

vi.mock("@/lib/api", () => ({
  addActAsParams: (p: URLSearchParams) => p,
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, statusText: string, _body: unknown) {
      super(statusText);
      this.status = status;
    }
  },
  isDemoMode: () => false,
  BASE_URL: "",
  // lib/api's own tests cover which errors these are; here, the one marked so.
  retryWontHelp: (error: unknown) => error instanceof Error && error.message === "won't change",
}));

import { ApiError } from "@/lib/api";
import { POLL_INTERVALS } from "@/lib/constants";

import { kubeRetry, refreshEvery, retryUpTo, usePollInterval, useWatchAwareInterval } from "../kube-query/polling";

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
}


describe("kubeRetry", () => {
  it("returns true for first failure with server error", () => {
    expect(kubeRetry(0, new Error("network"))).toBe(true);
  });

  it("returns false after one retry (the API client retries too)", () => {
    expect(kubeRetry(1, new Error("still failing"))).toBe(false);
  });

  it("returns false on 400 Bad Request", () => {
    expect(kubeRetry(0, new ApiError(400, "Bad Request", null))).toBe(false);
  });

  it("returns false on 403 Forbidden", () => {
    expect(kubeRetry(0, new ApiError(403, "Forbidden", null))).toBe(false);
  });

  it("returns false on 404 Not Found", () => {
    expect(kubeRetry(0, new ApiError(404, "Not Found", null))).toBe(false);
  });

  it("returns false on 409 Conflict", () => {
    expect(kubeRetry(0, new ApiError(409, "Conflict", null))).toBe(false);
  });

  it("returns true on 500 Internal Server Error", () => {
    expect(kubeRetry(0, new ApiError(500, "Internal Server Error", null))).toBe(true);
  });

  it("returns true on 502 Bad Gateway", () => {
    expect(kubeRetry(0, new ApiError(502, "Bad Gateway", null))).toBe(true);
  });

  it("returns true on 503 Service Unavailable", () => {
    expect(kubeRetry(0, new ApiError(503, "Service Unavailable", null))).toBe(true);
  });

  it("returns false on 5xx when failureCount >= 2 (exhausted)", () => {
    expect(kubeRetry(2, new ApiError(500, "ISE", null))).toBe(false);
  });

  it("returns false on 5xx when failureCount exceeds 2", () => {
    expect(kubeRetry(5, new ApiError(502, "Bad Gateway", null))).toBe(false);
  });

  it("returns true on non-ApiError at failureCount 0", () => {
    expect(kubeRetry(0, new TypeError("Failed to fetch"))).toBe(true);
  });

  it("returns false on non-ApiError at failureCount ≥ 2", () => {
    expect(kubeRetry(2, new TypeError("Failed to fetch"))).toBe(false);
  });


  it("returns false on 401 Unauthorized", () => {
    expect(kubeRetry(0, new ApiError(401, "Unauthorized", null))).toBe(false);
  });

  it("returns false on 422 Unprocessable", () => {
    expect(kubeRetry(0, new ApiError(422, "Unprocessable", null))).toBe(false);
  });

  it("returns false on what a retry can't change, such as a request that timed out", () => {
    expect(kubeRetry(0, new ApiError(503, "won't change", null))).toBe(false);
  });
});

describe("retryUpTo", () => {
  it("tries again up to its count, but not what a retry can't change", () => {
    const retry = retryUpTo(2);
    expect(retry(0, new TypeError("Failed to fetch"))).toBe(true);
    expect(retry(1, new ApiError(503, "Service Unavailable", null))).toBe(true);
    expect(retry(2, new TypeError("Failed to fetch"))).toBe(false);
    expect(retry(0, new ApiError(503, "won't change", null))).toBe(false);
  });
});


describe("refreshEvery", () => {
  const failed = (status: number) => new ApiError(status, "", {});
  const at = (data: unknown, error: unknown) => refreshEvery(10_000)({ state: { data, error } });

  it("goes on after a refresh fails, with or without rows on screen", () => {
    expect(at({ rows: [] }, failed(503))).toBe(10_000);
    expect(at(undefined, failed(500))).toBe(10_000);
    expect(at(undefined, new TypeError("Failed to fetch"))).toBe(10_000);
    // A refused refresh leaves what is there, and asks again.
    expect(at({ rows: [] }, failed(403))).toBe(10_000);
  });

  it("stops for a 4xx with nothing to show, which asking again won't change", () => {
    expect(at(undefined, failed(403))).toBe(false);
    expect(at(undefined, failed(404))).toBe(false);
  });

  it("refreshes an answer", () => {
    expect(at({ rows: [] }, null)).toBe(10_000);
  });
});

describe("useWatchAwareInterval", () => {
  it("returns WATCH_FALLBACK when resource/namespace watch is active", () => {
    _storeState.activeWatchResources = new Set(["pods/production"]);
    const { result } = renderHook(() => useWatchAwareInterval("pods", "production", 30_000), {
      wrapper: createWrapper(),
    });
    expect(result.current).toBe(POLL_INTERVALS.WATCH_FALLBACK);
  });

  it("returns WATCH_FALLBACK when global resource watch is active", () => {
    _storeState.activeWatchResources = new Set(["pods/"]);
    const { result } = renderHook(() => useWatchAwareInterval("pods", "production", 30_000), {
      wrapper: createWrapper(),
    });
    expect(result.current).toBe(POLL_INTERVALS.WATCH_FALLBACK);
  });

  it("returns baseInterval when no watch is active", () => {
    _storeState.activeWatchResources = new Set();
    const { result } = renderHook(() => useWatchAwareInterval("pods", "production", 30_000), {
      wrapper: createWrapper(),
    });
    expect(result.current).toBe(30_000);
  });

  it("returns baseInterval when different resource is watched", () => {
    _storeState.activeWatchResources = new Set(["deployments/production"]);
    const { result } = renderHook(() => useWatchAwareInterval("pods", "production", 15_000), {
      wrapper: createWrapper(),
    });
    expect(result.current).toBe(15_000);
  });
});


describe("usePollInterval", () => {
  it("scales the interval by the refresh speed and stops while paused", () => {
    try {
      _storeState.pollSpeedMultiplier = 2;
      expect(renderHook(() => usePollInterval(30_000)).result.current).toBe(60_000);
      _storeState.pollSpeedMultiplier = 0.5;
      expect(renderHook(() => usePollInterval(10_000)).result.current).toBe(5_000);
      _storeState.isRefreshPaused = true;
      expect(renderHook(() => usePollInterval(10_000)).result.current).toBe(false);
    } finally {
      _storeState.pollSpeedMultiplier = 1;
      _storeState.isRefreshPaused = false;
    }
  });
});
