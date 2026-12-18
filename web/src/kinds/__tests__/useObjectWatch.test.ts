// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KindDef } from "@/kinds/types";
import { useAppStore } from "@/stores/appStore";

import { objectVersions, useObjectWatch } from "../useObjectWatch";

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  close = vi.fn();
  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }
  receive(type: string, payload: unknown) {
    this.onmessage?.({ data: JSON.stringify({ type, payload }) });
  }
}

const configMaps = { id: "configmaps", kind: "ConfigMap", group: "", version: "v1", resource: "configmaps", namespaced: true, listable: true } as unknown as KindDef;
const obj = (rv: string) => ({ metadata: { name: "settings", namespace: "shop", resourceVersion: rv } });

describe("objectVersions", () => {
  it("reads the object's version from each kind of message, and null when it is gone", () => {
    expect(objectVersions({ type: "resource_watch_snapshot", payload: { items: [obj("4")] } })).toEqual(["4"]);
    expect(objectVersions({ type: "resource_watch_snapshot", payload: { items: [] } })).toEqual([null]);
    expect(objectVersions({ type: "resource_watch", payload: { eventType: "MODIFIED", object: obj("5") } })).toEqual(["5"]);
    expect(objectVersions({ type: "resource_watch_batch", payload: [{ eventType: "MODIFIED", object: obj("6") }, { eventType: "DELETED", object: obj("7") }] })).toEqual(["6", null]);
    expect(objectVersions({ type: "error", payload: "x" })).toBeUndefined();
  });
});

describe("useObjectWatch", () => {
  beforeEach(() => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    MockWebSocket.instances = [];
    useAppStore.setState({ backendHealthy: true, currentContext: "colima", contextConfirmed: true, impersonation: null });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("watches the one object and reports its changes", async () => {
    const onChange = vi.fn();
    const { result } = renderHook(() => useObjectWatch(configMaps, "shop", "settings", true, onChange));
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws = MockWebSocket.instances[0]!;
    const q = new URL(ws.url).searchParams;
    expect(ws.url).toContain("/ws/watch?");
    expect(q.get("fieldSelector")).toBe("metadata.name=settings");
    expect(q.get("namespace")).toBe("shop");
    expect(q.get("resource")).toBe("configmaps");

    act(() => ws.receive("resource_watch_snapshot", { items: [obj("4")] }));
    expect(result.current).toBe(true);
    act(() => ws.receive("resource_watch", { eventType: "MODIFIED", object: obj("5") }));
    expect(onChange.mock.calls).toEqual([["4"], ["5"]]);
  });

  it("watches an RBAC object by a name with colons", async () => {
    const clusterRoles = { id: "clusterroles", kind: "ClusterRole", group: "rbac.authorization.k8s.io", version: "v1", resource: "clusterroles", namespaced: false, listable: true } as unknown as KindDef;
    renderHook(() => useObjectWatch(clusterRoles, "", "system:aggregate-to-edit", true, () => {}));
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    expect(new URL(MockWebSocket.instances[0]!.url).searchParams.get("fieldSelector")).toBe("metadata.name=system:aggregate-to-edit");
  });

  it("doesn't watch a name the selector can't carry, so the page polls", async () => {
    renderHook(() => useObjectWatch(configMaps, "shop", "a,b=c", true, () => {}));
    await new Promise((r) => setTimeout(r, 100));
    expect(MockWebSocket.instances).toHaveLength(0);
  });

  // An object's page opened by a link to the cluster the browser
  // remembers: the socket opened during the switch named no cluster and
  // stayed on the one the session was on.
  it("opens once a switch has ended, on the cluster switched to", async () => {
    useAppStore.setState({ currentContext: "staging", contextConfirmed: false, isSwitchingContext: true, switchingContextName: "staging" });
    renderHook(() => useObjectWatch(configMaps, "shop", "settings", true, () => {}));
    await new Promise((r) => setTimeout(r, 150));
    act(() => { useAppStore.setState({ contextConfirmed: true, isSwitchingContext: false, switchingContextName: "" }); });
    await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 100));
    const open = MockWebSocket.instances.filter((ws) => ws.close.mock.calls.length === 0);
    expect(open.map((ws) => new URL(ws.url).searchParams.get("ctx"))).toEqual(["staging"]);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("stays closed when the page has another watch", async () => {
    renderHook(() => useObjectWatch(configMaps, "shop", "settings", false, () => {}));
    await new Promise((r) => setTimeout(r, 100));
    expect(MockWebSocket.instances).toHaveLength(0);
  });
});
