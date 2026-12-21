// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const put = vi.hoisted(() => vi.fn(() => Promise.resolve({ data: { settings: [] } })));
vi.mock("@/lib/api", () => ({ apiClient: { put } }));

import { useResetSetting, useUpdateSettings } from "../useSettings";

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["updates"], { enabled: true });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, wrapper };
}

describe("settings changes and the update notice", () => {
  // update_check turned off has to take the banner away without waiting an hour.
  it("asks for the update status again after saving a setting", async () => {
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useUpdateSettings(), { wrapper });
    act(() => {
      result.current.mutate({ update_check: false });
    });
    await waitFor(() => expect(client.getQueryState(["updates"])?.isInvalidated).toBe(true));
  });

  it("asks for the update status again after resetting one", async () => {
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useResetSetting(), { wrapper });
    act(() => {
      result.current.mutate("update_check");
    });
    await waitFor(() => expect(client.getQueryState(["updates"])?.isInvalidated).toBe(true));
  });
});
