// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { contexts } = vi.hoisted(() => ({ contexts: { data: undefined as { name: string; isCurrent: boolean }[] | undefined, errorUpdatedAt: 0, isPlaceholderData: false } }));
vi.mock("@/hooks/kube-query/resource-hooks", () => ({ useContexts: () => contexts }));

import { useKnownContext } from "@/hooks/cluster/useKnownContext";
import { useAppStore } from "@/stores/appStore";

describe("useKnownContext", () => {
  beforeEach(() => {
    contexts.data = [{ name: "colima", isCurrent: true }, { name: "mk", isCurrent: false }];
    contexts.errorUpdatedAt = 0;
    contexts.isPlaceholderData = false;
    useAppStore.setState({ currentContext: "colima", isSwitchingContext: false, switchingContextName: "" });
  });

  it("is unknown until the server's list of clusters is in", () => {
    contexts.data = undefined;
    expect(renderHook(() => useKnownContext()).result.current).toBeUndefined();
  });

  it("stays the shown cluster after the list failed, while it is asked for again", () => {
    // React Query makes a refetch with no data pending, not an error: the page keyed by the cluster mustn't remount and ask again.
    contexts.data = undefined;
    contexts.errorUpdatedAt = 1;
    expect(renderHook(() => useKnownContext()).result.current).toBe("colima");
  });

  it("is the shown cluster once the list has it, else the server's", () => {
    expect(renderHook(() => useKnownContext()).result.current).toBe("colima");
    useAppStore.setState({ currentContext: "" });
    expect(renderHook(() => useKnownContext()).result.current).toBe("colima");
  });

  it("is unknown on the way to another cluster, and from a list from before a switch", () => {
    useAppStore.setState({ isSwitchingContext: true, switchingContextName: "mk" });
    expect(renderHook(() => useKnownContext()).result.current).toBeUndefined();
    useAppStore.setState({ isSwitchingContext: false, switchingContextName: "", currentContext: "" });
    contexts.isPlaceholderData = true;
    expect(renderHook(() => useKnownContext()).result.current).toBeUndefined();
  });
});
