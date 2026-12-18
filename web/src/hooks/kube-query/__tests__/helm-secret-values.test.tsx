// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { dehydrate, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { get } = vi.hoisted(() => ({
  get: vi.fn(async (url: string) => ({ data: { notes: "", manifest: url.includes("showValues=true") ? "password: hunter2" : "password: sha256:0c6e7b1f0a42" } })),
}));
vi.mock("@/lib/api", () => ({ apiClient: { get } }));

import { useAppStore } from "@/stores/appStore";

import { useHelmReleaseSecretValues } from "../helm-hooks";

const holdsValues = (qc: QueryClient) => JSON.stringify(qc.getQueryCache().getAll().map((q) => q.state.data)).includes("hunter2");

function setup(initialProps: { namespace: string; name: string; enabled: boolean }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
  const hook = renderHook((p: { namespace: string; name: string; enabled: boolean }) => useHelmReleaseSecretValues(p.namespace, p.name, { enabled: p.enabled }), { wrapper, initialProps });
  return { qc, ...hook };
}

describe("useHelmReleaseSecretValues", () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: "dev", impersonation: null });
    get.mockClear();
  });

  it("asks for the values only once shown, and keeps none in the cache once hidden", async () => {
    const { qc, result } = setup({ namespace: "apps", name: "web", enabled: true });
    expect(result.current.shown).toBe(false);
    expect(get).not.toHaveBeenCalled();

    act(() => result.current.toggle());
    await waitFor(() => expect(result.current.data?.manifest).toBe("password: hunter2"));
    expect(get).toHaveBeenCalledWith("/api/v1/helm/releases/apps/web?showValues=true", expect.anything());

    act(() => result.current.toggle());
    expect(result.current.shown).toBe(false);
    expect(result.current.data).toBeUndefined();
    expect(holdsValues(qc)).toBe(false);
    expect(JSON.stringify(dehydrate(qc))).not.toContain("hunter2");
  });

  it("shows hashes again after the release is left and opened again", async () => {
    const { qc, result, rerender } = setup({ namespace: "apps", name: "web", enabled: true });
    act(() => result.current.toggle());
    await waitFor(() => expect(result.current.data?.manifest).toBe("password: hunter2"));

    rerender({ namespace: "apps", name: "api", enabled: true });
    expect(result.current.shown).toBe(false);
    await waitFor(() => expect(holdsValues(qc)).toBe(false));

    rerender({ namespace: "apps", name: "web", enabled: true });
    expect(result.current.shown).toBe(false);
    expect(result.current.data).toBeUndefined();
  });

  it("hides the values when the cluster or the Act As identity changes", async () => {
    const { qc, result, rerender } = setup({ namespace: "apps", name: "web", enabled: true });
    act(() => result.current.toggle());
    await waitFor(() => expect(result.current.data?.manifest).toBe("password: hunter2"));

    act(() => { useAppStore.setState({ currentContext: "prod" }); });
    rerender({ namespace: "apps", name: "web", enabled: true });
    expect(result.current.shown).toBe(false);
    await waitFor(() => expect(holdsValues(qc)).toBe(false));

    act(() => result.current.toggle());
    await waitFor(() => expect(result.current.data?.manifest).toBe("password: hunter2"));
    act(() => { useAppStore.setState({ impersonation: { user: "jane", groups: [] } }); });
    expect(result.current.shown).toBe(false);
    await waitFor(() => expect(holdsValues(qc)).toBe(false));
  });

  it("keeps the values out of the cache while another view of the release is open", async () => {
    const { qc, result, rerender } = setup({ namespace: "apps", name: "web", enabled: true });
    act(() => result.current.toggle());
    await waitFor(() => expect(result.current.data?.manifest).toBe("password: hunter2"));
    rerender({ namespace: "apps", name: "web", enabled: false });
    expect(result.current.data).toBeUndefined();
    await waitFor(() => expect(holdsValues(qc)).toBe(false));
  });
});
