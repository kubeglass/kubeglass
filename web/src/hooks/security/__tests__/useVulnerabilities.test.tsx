// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import type * as ApiModule from "@/lib/api";
import { ApiError } from "@/lib/api";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof ApiModule>()), apiClient: { get } }));

import { useVulnerabilities } from "../useVulnerabilities";

describe("useVulnerabilities", () => {
  it("goes on refreshing after a refresh fails, so the findings catch up once the server answers again", async () => {
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    get.mockResolvedValueOnce({ vulnerabilities: [], summary: { total: 0, bySeverity: {}, fixable: 0, uniqueImages: 0, uniqueCVEs: 0, reportCount: 0 }, scanner: "ok" });
    const { result } = renderHook(() => useVulnerabilities(), { wrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    get.mockRejectedValue(new ApiError(502, "Bad Gateway", { error: "api_unreachable", message: "the cluster's API server didn't answer" }));
    void result.current.refetch();
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.data).toBeDefined();
    const query = client.getQueryCache().find({ queryKey: ["vulnerabilities"], exact: false })!;
    const interval = query.observers[0]!.options.refetchInterval as (q: typeof query) => number | false;
    expect(interval(query)).toBe(60_000);
  });
});
