// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";

import { useContextNamespaceDefault } from "../useContextNamespaceDefault";

const state = {
  contexts: [{ name: "dev", cluster: "dev", namespace: "team-a" }] as { name: string; cluster: string; namespace?: string }[],
  namespacesError: null as unknown,
};

vi.mock("@/hooks/kube-query/resource-hooks", () => ({
  useContexts: () => ({ data: state.contexts }),
  useNamespaces: () => ({ error: state.namespacesError }),
}));

describe("useContextNamespaceDefault", () => {
  beforeEach(() => {
    state.contexts = [{ name: "dev", cluster: "dev", namespace: "team-a" }];
    state.namespacesError = null;
    useAppStore.setState({ currentContext: "dev", currentNamespace: "all", allowedNamespacesByContext: {} });
  });

  it("switches to the kubeconfig namespace when namespaces are forbidden", () => {
    state.namespacesError = new ApiError(403, "Forbidden", null);
    renderHook(() => useContextNamespaceDefault());
    expect(useAppStore.getState().currentNamespace).toBe("team-a");
    expect(useAppStore.getState().allowedNamespacesByContext.dev).toEqual(["team-a"]);
  });

  it("leaves users who can list namespaces alone", () => {
    renderHook(() => useContextNamespaceDefault());
    expect(useAppStore.getState().currentNamespace).toBe("all");
    expect(useAppStore.getState().allowedNamespacesByContext.dev).toBeUndefined();
  });

  it("keeps allowed namespaces the user already set", () => {
    state.namespacesError = new ApiError(403, "Forbidden", null);
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["team-b"] } });
    renderHook(() => useContextNamespaceDefault());
    expect(useAppStore.getState().allowedNamespacesByContext.dev).toEqual(["team-b"]);
    expect(useAppStore.getState().currentNamespace).toBe("all");
  });
});
