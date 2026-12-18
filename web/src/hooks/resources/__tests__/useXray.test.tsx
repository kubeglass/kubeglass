// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get } }));

import { useXray } from "../useXray";

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;

// A Knative Service (services in serving.knative.dev) got the tree of the core Service of its name.
describe("useXray", () => {
  it("asks for the object's tree with its group, empty for the core group", async () => {
    get.mockResolvedValue({ data: { kind: "Service", name: "hello", status: "ok", relationship: "self" } });
    renderHook(() => useXray("services", "hello", "shop", "serving.knative.dev"), { wrapper });
    await waitFor(() => expect(get).toHaveBeenCalledWith("/api/v1/xray/namespaces/shop/services/hello?group=serving.knative.dev", expect.anything()));
    renderHook(() => useXray("services", "hello", "shop", ""), { wrapper });
    await waitFor(() => expect(get).toHaveBeenCalledWith("/api/v1/xray/namespaces/shop/services/hello?group=", expect.anything()));
    renderHook(() => useXray("nodes", "n1", undefined, ""), { wrapper });
    await waitFor(() => expect(get).toHaveBeenCalledWith("/api/v1/xray/nodes/n1?group=", expect.anything()));
  });
});
