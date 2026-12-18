// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/kube-query", async (orig) => ({ ...(await orig<object>()), useResourceEvents: () => ({ data: [] }) }));

import { DescribeView } from "../DescribeView";

// A filter that matched no line left "No describe output.", as if there were nothing to describe.
describe("DescribeView", () => {
  it("says no line matches the filter when none does", () => {
    const cm = { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "settings", namespace: "shop" }, data: { mode: "fast" } };
    render(<QueryClientProvider client={new QueryClient()}><DescribeView resource={cm as never} namespace="shop" name="settings" /></QueryClientProvider>);
    expect(screen.getByText(/Name:\s+settings/)).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Filter the describe output…" }), { target: { value: "zzz" } });
    expect(screen.getByText("No line matches “zzz”.")).toBeInTheDocument();
    expect(screen.queryByText("No describe output.")).toBeNull();
  });
});
