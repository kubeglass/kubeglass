// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), isDemoMode: () => true }));

import { useWhoAmI } from "../usePermissions";

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

describe("useWhoAmI in demo mode", () => {
  // The Audit log and Drift are the admin's; the demo has data for both.
  it("is an admin, so the admin's pages show", async () => {
    const { result } = renderHook(() => useWhoAmI(), { wrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.data).toMatchObject({ authMode: "demo", isAdmin: true });
  });
});
