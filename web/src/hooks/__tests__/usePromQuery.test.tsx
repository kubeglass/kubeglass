// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { usePromQuery } from "@/hooks/observability/usePromQuery";

const postMock = vi.fn();

vi.mock("@/lib/api", () => ({
  addActAsParams: (p: URLSearchParams) => p,
  apiClient: {
    post: (...args: unknown[]) => postMock(...args),
    get: vi.fn(),
  },
}));

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
      },
    },
  });

  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

describe("usePromQuery", () => {
  beforeEach(() => {
    postMock.mockResolvedValue({
      resultType: "matrix",
      series: [],
      stats: { executionTimeMs: 12, source: "prometheus" },
    });
  });

  afterEach(() => {
    postMock.mockReset();
  });

  it("sends start and end based on the selected panel range", async () => {
    const { result } = renderHook(() => usePromQuery("up", "24h"), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(postMock).toHaveBeenCalledTimes(1);
    const [path, payload, options] = postMock.mock.calls[0] ?? [];
    expect(path).toBe("/api/v1/metrics/query");
    expect(payload).toMatchObject({
      query: "up",
      type: "range",
    });
    expect(options).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));

    const startMs = new Date((payload as { start: string }).start).getTime();
    const endMs = new Date((payload as { end: string }).end).getTime();
    const deltaMs = endMs - startMs;

    expect(deltaMs).toBeGreaterThanOrEqual((24 * 60 * 60 * 1000) - 1000);
    expect(deltaMs).toBeLessThanOrEqual((24 * 60 * 60 * 1000) + 1000);
  });
});