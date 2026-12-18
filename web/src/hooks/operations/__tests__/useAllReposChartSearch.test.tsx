// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: { get: vi.fn() } }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get: api.get } }));

import { ApiError } from "@/lib/api";

import { useAllReposChartSearch } from "../useHelmCatalog";

const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: new QueryClient() }, children);
const chart = (name: string) => ({ name, version: "1.0.0", app_version: "1.0", description: "" });

describe("useAllReposChartSearch", () => {
  it("searches every repository, sorts the charts by name and names the repositories without an index", async () => {
    api.get.mockImplementation((path: string) => {
      if (path.startsWith("/api/v1/helm/repos/bitnami/")) return Promise.resolve({ data: [chart("bitnami/redis"), chart("bitnami/nginx")] });
      if (path.startsWith("/api/v1/helm/repos/grafana/")) return Promise.resolve({ data: [chart("grafana/grafana")] });
      if (path.startsWith("/api/v1/helm/repos/fresh/")) return Promise.reject(new ApiError(404, "Not Found", { error: "not_found", message: "index for repository \"fresh\" not found" }));
      return Promise.reject(new ApiError(500, "Internal Server Error", { error: "helm_error", message: "boom" }));
    });
    const { result } = renderHook(() => useAllReposChartSearch(["bitnami", "grafana", "fresh", "broken"], "re"), { wrapper });
    await waitFor(() => expect(result.current.failed).toEqual(["broken"]));
    expect(result.current.charts.map((c) => `${c.repo}:${c.name}`)).toEqual(["grafana:grafana/grafana", "bitnami:bitnami/nginx", "bitnami:bitnami/redis"]);
    expect(result.current.unindexed).toEqual(["fresh"]);
    expect(api.get).toHaveBeenCalledWith("/api/v1/helm/repos/bitnami/charts?keyword=re", expect.anything());
  });
});
