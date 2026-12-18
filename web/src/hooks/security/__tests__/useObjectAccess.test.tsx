// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import type { PermissionCheck } from "@/types";

const asked = vi.hoisted(() => ({ checks: [] as PermissionCheck[] }));
vi.mock("../can-i", () => ({
  askCanI: (checks: PermissionCheck[]) => {
    asked.checks = checks;
    return Promise.resolve({ user: "me", results: checks.map((c) => ({ ...c, allowed: c.verb !== "patch" })) });
  },
}));

import { useObjectAccess } from "../useObjectAccess";

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe("useObjectAccess", () => {
  // The YAML editor saves with a patch of what changed: a user with patch but not update may save.
  it("asks for the patch an edit saves with", async () => {
    const target = { group: "apps", resource: "deployments", namespace: "shop", name: "web", logs: true, exec: false };
    const { result } = renderHook(() => useObjectAccess(target), { wrapper });
    await waitFor(() => expect(result.current.known).toBe(true));
    expect(asked.checks).toContainEqual({ verb: "patch", resource: "deployments", namespace: "shop", name: "web", group: "apps" });
    expect(asked.checks.some((c) => c.verb === "update")).toBe(false);
    expect(result.current).toMatchObject({ edit: false, logs: true });
  });
});
