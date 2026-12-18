// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiModule from "@/lib/api";
import type { ServerClusterMark } from "@/lib/cluster-settings";

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof ApiModule>()), apiClient: api }));

import { reconcile, useClusterSettingsSync, useMyClusterSettings } from "@/hooks/cluster/useClusterSettingsSync";
import { useAppStore } from "@/stores/appStore";

const wrapper = (client: QueryClient) => ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

beforeEach(() => {
  localStorage.removeItem("kubeglass-cluster-settings-user");
  useAppStore.setState({ demoActive: false, clusterMarks: {}, allowedNamespacesByContext: {}, recentNamespaces: {} });
});
afterEach(() => {
  api.get.mockReset();
  api.put.mockReset();
});

describe("reconcile", () => {
  const server = (clusters: Record<string, ServerClusterMark>) => ({ storage: "server" as const, user: "alice", clusters });
  const here = { marks: { prod: { production: true } }, allowed: {} };

  it("sends up what the browser had before the server kept it", () => {
    expect(reconcile(server({}), here, null)).toEqual({ upload: ["prod"] });
  });
  it("takes the server's settings otherwise", () => {
    expect(reconcile(server({ dev: { color: "red" } }), here, null)).toEqual({ apply: { marks: { dev: { color: "red" } }, allowed: {} } });
    // Another user's settings in this browser are never sent up as alice's.
    expect(reconcile(server({}), here, "bob")).toEqual({ apply: { marks: {}, allowed: {} } });
    expect(reconcile(server({ prod: { production: true } }), here, "alice")).toEqual({});
  });
});

describe("useClusterSettingsSync", () => {
  it("leaves the browser's settings alone in local mode", async () => {
    api.get.mockResolvedValue({ data: { storage: "browser", clusters: {} } });
    useAppStore.setState({ clusterMarks: { prod: { color: "red" } } });
    const client = new QueryClient();
    renderHook(() => useClusterSettingsSync(), { wrapper: wrapper(client) });
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    act(() => useAppStore.getState().setClusterMark("prod", { readOnly: true }));
    expect(api.put).not.toHaveBeenCalled();
    expect(useAppStore.getState().clusterMarks.prod).toEqual({ color: "red", readOnly: true });
  });

  it("takes the server's settings and sends every change back", async () => {
    localStorage.setItem("kubeglass-cluster-settings-user", "alice");
    api.get.mockResolvedValue({ data: { storage: "server", user: "alice", clusters: { prod: { displayName: "Prod", allowedNamespaces: ["shop"] } } } });
    api.put.mockResolvedValue({});
    useAppStore.setState({ clusterMarks: { old: { color: "red" } } });
    const client = new QueryClient();
    renderHook(() => useClusterSettingsSync(), { wrapper: wrapper(client) });
    await waitFor(() => expect(useAppStore.getState().clusterMarks).toEqual({ prod: { displayName: "Prod" } }));
    expect(useAppStore.getState().allowedNamespacesByContext).toEqual({ prod: ["shop"] });
    expect(api.put).not.toHaveBeenCalled();

    act(() => useAppStore.getState().setClusterMark("prod", { defaultNamespace: "shop" }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith("/api/v1/me/clusters/prod", { displayName: "Prod", defaultNamespace: "shop", allowedNamespaces: ["shop"] }));
    expect(api.put).toHaveBeenCalledTimes(1);
  });

  it("doesn't send a change another tab made, which that tab sends", async () => {
    localStorage.setItem("kubeglass-cluster-settings-user", "alice");
    api.get.mockResolvedValue({ data: { storage: "server", user: "alice", clusters: { prod: { displayName: "Prod" } } } });
    api.put.mockResolvedValue({});
    const client = new QueryClient();
    renderHook(() => useClusterSettingsSync(), { wrapper: wrapper(client) });
    await waitFor(() => expect(useAppStore.getState().clusterMarks).toEqual({ prod: { displayName: "Prod" } }));

    const saved = JSON.parse(localStorage.getItem("kubeglass-store")!) as { state: Record<string, unknown>; version: number };
    const theirs = { ...saved, state: { ...saved.state, clusterMarks: { prod: { displayName: "Prod", readOnly: true } } } };
    act(() => {
      // The other tab saves, and the browser tells this one.
      localStorage.setItem("kubeglass-store", JSON.stringify(theirs));
      window.dispatchEvent(new StorageEvent("storage", { key: "kubeglass-store", newValue: JSON.stringify(theirs), storageArea: localStorage }));
    });
    expect(useAppStore.getState().clusterMarks.prod).toEqual({ displayName: "Prod", readOnly: true });
    await Promise.resolve();
    expect(api.put).not.toHaveBeenCalled();
  });

  it("puts the server's settings back when a save fails", async () => {
    localStorage.setItem("kubeglass-cluster-settings-user", "alice");
    api.get.mockResolvedValue({ data: { storage: "server", user: "alice", clusters: { prod: { color: "blue" } } } });
    api.put.mockRejectedValue(new Error("down"));
    const client = new QueryClient();
    renderHook(() => useClusterSettingsSync(), { wrapper: wrapper(client) });
    await waitFor(() => expect(useAppStore.getState().clusterMarks).toEqual({ prod: { color: "blue" } }));
    act(() => useAppStore.getState().setClusterMark("prod", { color: "red" }));
    await waitFor(() => expect(useAppStore.getState().clusterMarks).toEqual({ prod: { color: "blue" } }));
  });
});

describe("useClusterSettingsSync in local mode", () => {
  const local = (namespaces?: Record<string, string[]>) => ({ data: { storage: "browser", clusters: {}, ...(namespaces ? { namespaces } : {}) } });
  const putsOf = () => api.put.mock.calls.map(([path, body]) => [path, (body as { namespaces: string[] }).namespaces]);

  it("sends the server the namespaces worked in that it doesn't have, and each change after", async () => {
    api.get.mockResolvedValue(local({ kind: ["dev"], gone: ["old"] }));
    api.put.mockResolvedValue({});
    useAppStore.setState({ allowedNamespacesByContext: { kind: ["dev"], "arn:aws:eks:1:cluster/shop": ["shop"] }, clusterMarks: { colima: { defaultNamespace: "kg" } } });
    renderHook(() => useClusterSettingsSync(), { wrapper: wrapper(new QueryClient()) });
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(3));
    expect(putsOf()).toEqual(expect.arrayContaining([
      ["/api/v1/me/clusters/gone/namespaces", []],
      ["/api/v1/me/clusters/arn%3Aaws%3Aeks%3A1%3Acluster%2Fshop/namespaces", ["shop"]],
      ["/api/v1/me/clusters/colima/namespaces", ["kg"]],
    ]));

    api.put.mockClear();
    act(() => useAppStore.getState().setAllowedNamespaces("kind", ["dev", "test"]));
    await waitFor(() => expect(putsOf()).toEqual([["/api/v1/me/clusters/kind/namespaces", ["dev", "test"]]]));
    // A change to something else sends nothing.
    act(() => useAppStore.getState().setClusterMark("kind", { color: "red" }));
    await Promise.resolve();
    expect(api.put).toHaveBeenCalledTimes(1);
  });

  // Every open tab sent what the tab that changed them had sent already.
  it("leaves the namespaces another tab changed to that tab, and knows the server has them", async () => {
    api.get.mockResolvedValue(local({ kind: ["dev"] }));
    api.put.mockResolvedValue({});
    useAppStore.setState({ allowedNamespacesByContext: { kind: ["dev"] } });
    const { result } = renderHook(() => {
      useClusterSettingsSync();
      return useMyClusterSettings().data;
    }, { wrapper: wrapper(new QueryClient()) });
    await waitFor(() => expect(result.current?.namespaces).toEqual({ kind: ["dev"] }));
    api.put.mockClear();

    const saved = JSON.parse(localStorage.getItem("kubeglass-store")!) as { state: Record<string, unknown>; version: number };
    const theirs = JSON.stringify({ ...saved, state: { ...saved.state, allowedNamespacesByContext: { kind: ["dev", "test"] } } });
    act(() => {
      localStorage.setItem("kubeglass-store", theirs);
      window.dispatchEvent(new StorageEvent("storage", { key: "kubeglass-store", newValue: theirs, storageArea: localStorage }));
    });
    expect(useAppStore.getState().allowedNamespacesByContext).toEqual({ kind: ["dev", "test"] });
    await Promise.resolve();
    expect(api.put).not.toHaveBeenCalled();

    // Back to what this tab had: the server has the other tab's now, so it is sent.
    act(() => useAppStore.getState().setAllowedNamespaces("kind", ["dev"]));
    await waitFor(() => expect(putsOf()).toEqual([["/api/v1/me/clusters/kind/namespaces", ["dev"]]]));
  });

  it("doesn't send its namespaces over another tab's when it reads the server's again", async () => {
    api.get.mockResolvedValue(local({ kind: ["dev"] }));
    api.put.mockResolvedValue({});
    useAppStore.setState({ allowedNamespacesByContext: { kind: ["dev"] } });
    const client = new QueryClient();
    const { result } = renderHook(() => {
      useClusterSettingsSync();
      return useMyClusterSettings().data;
    }, { wrapper: wrapper(client) });
    await waitFor(() => expect(result.current?.namespaces).toEqual({ kind: ["dev"] }));
    // Another tab sent others meanwhile.
    api.get.mockResolvedValue(local({ kind: ["other-tab"] }));
    await act(() => client.refetchQueries({ queryKey: ["me", "clusters"] }));
    await waitFor(() => expect(result.current?.namespaces).toEqual({ kind: ["other-tab"] }));
    expect(api.put).not.toHaveBeenCalled();
    // A change made here goes up.
    act(() => useAppStore.getState().setAllowedNamespaces("kind", ["dev", "test"]));
    await waitFor(() => expect(putsOf()).toEqual([["/api/v1/me/clusters/kind/namespaces", ["dev", "test"]]]));
  });

  it("sends one cluster's namespaces one at a time, the latest last", async () => {
    // As a loaded machine answers: a little later than the next microtask.
    api.get.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(local({})), 5)));
    let answer: () => void = () => {};
    api.put.mockImplementation(() => new Promise<void>((resolve) => { answer = resolve; }));
    const { result } = renderHook(() => {
      useClusterSettingsSync();
      return useMyClusterSettings();
    }, { wrapper: wrapper(new QueryClient()) });
    // The store is followed once the server's settings are in, not when they are asked for.
    await waitFor(() => expect(result.current.data).toBeDefined());
    act(() => useAppStore.getState().setAllowedNamespaces("kind", ["a"]));
    act(() => useAppStore.getState().setAllowedNamespaces("kind", ["a", "b"]));
    act(() => useAppStore.getState().setAllowedNamespaces("kind", ["a", "b", "c"]));
    expect(putsOf()).toEqual([["/api/v1/me/clusters/kind/namespaces", ["a"]]]);
    await act(async () => { answer(); await Promise.resolve(); });
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(putsOf()[1]).toEqual(["/api/v1/me/clusters/kind/namespaces", ["a", "b", "c"]]);
    await act(async () => { answer(); await Promise.resolve(); });
  });

  it("sends nothing to a server that doesn't take them, or in the demo", async () => {
    api.get.mockResolvedValue(local());
    useAppStore.setState({ allowedNamespacesByContext: { kind: ["dev"] } });
    renderHook(() => useClusterSettingsSync(), { wrapper: wrapper(new QueryClient()) });
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    act(() => useAppStore.getState().setAllowedNamespaces("kind", ["dev", "test"]));
    expect(api.put).not.toHaveBeenCalled();

    api.get.mockResolvedValue(local({}));
    useAppStore.setState({ demoActive: true });
    renderHook(() => useClusterSettingsSync(), { wrapper: wrapper(new QueryClient()) });
    act(() => useAppStore.getState().setAllowedNamespaces("kind", ["demo"]));
    await act(async () => { await Promise.resolve(); });
    expect(api.put).not.toHaveBeenCalled();
  });
});
