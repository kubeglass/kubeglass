// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const whoami = vi.hoisted(() => ({ state: { data: undefined, isLoading: false, isError: false } }));

vi.mock("@/lib/api", () => ({
  apiClient: { post: () => Promise.resolve({ data: { user: "u", results: [] } }) },
  isDemoMode: () => false,
}));
vi.mock("@/hooks/security/usePermissions", () => ({ useWhoAmI: () => whoami.state }));
vi.mock("@/hooks/kube-query/resource-hooks", () => ({
  useClusterInfo: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("@/stores/appStore", () => ({
  useAppStore: (select: (s: { currentNamespace: string; currentContext: string }) => unknown) =>
    select({ currentNamespace: "all", currentContext: "dev" }),
}));

import { useCapabilityProfile } from "../useCapabilityProfile";

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe("useCapabilityProfile", () => {
  beforeEach(() => {
    whoami.state = { data: undefined, isLoading: false, isError: false };
  });

  // Detail pages hide tabs until the profile loads and reset ?tab= when the
  // tab is hidden, so "no data yet" must not read as "loaded".
  it("reports loading while identity has not arrived", async () => {
    const { result } = renderHook(() => useCapabilityProfile(), { wrapper });
    await act(() => new Promise((r) => setTimeout(r, 50))); // let the probe resolve

    expect(result.current.loading).toBe(true);
  });

  it("stops loading when the identity request fails", async () => {
    whoami.state = { data: undefined, isLoading: false, isError: true };

    const { result } = renderHook(() => useCapabilityProfile(), { wrapper });
    await act(() => new Promise((r) => setTimeout(r, 50)));

    expect(result.current.loading).toBe(false);
  });
});
