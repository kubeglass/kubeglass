// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/notifications/Toast", () => ({
  kubeToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));
vi.mock("@/hooks/kube-query", () => ({ fetchContexts: vi.fn() }));

const { kubeToast } = await import("@/components/notifications/Toast");
const { fetchContexts } = await import("@/hooks/kube-query");
const { followSessionCluster } = await import("../session-follow");
const { useAppStore } = await import("@/stores/appStore");

const contexts = (...names: string[]) => names.map((name) => ({ name, cluster: name, isCurrent: false }));

describe("followSessionCluster", () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: "new-context", isSwitchingContext: false });
  });
  afterEach(() => {
    vi.mocked(kubeToast.warning).mockClear();
    useAppStore.setState({ currentContext: "" });
  });

  // A context removed with kubectl while the tab showed it: the server moved
  // the session to the default cluster, and the tab said only that the
  // cluster was switched in a copy of the tab or KubeGlass restarted.
  it("says the cluster the tab showed was removed from the kubeconfig", async () => {
    vi.mocked(fetchContexts).mockResolvedValue(contexts("colima", "staging"));
    await followSessionCluster(new QueryClient(), "colima");
    expect(useAppStore.getState().currentContext).toBe("colima");
    expect(kubeToast.warning).toHaveBeenCalledWith("new-context was removed from the kubeconfig, so this tab is now on colima.");
  });

  it("gives the usual reasons when the cluster is still in the kubeconfig, or the list doesn't load", async () => {
    vi.mocked(fetchContexts).mockResolvedValue(contexts("colima", "new-context"));
    await followSessionCluster(new QueryClient(), "colima");
    expect(kubeToast.warning).toHaveBeenLastCalledWith(expect.stringMatching(/^This tab is now on colima: the cluster was switched in a copy of this tab/));

    useAppStore.setState({ currentContext: "new-context" });
    vi.mocked(fetchContexts).mockRejectedValue(new Error("offline"));
    await followSessionCluster(new QueryClient({ defaultOptions: { queries: { retry: false } } }), "colima");
    expect(kubeToast.warning).toHaveBeenLastCalledWith(expect.stringMatching(/^This tab is now on colima: /));
  });

  it("does nothing for the cluster the tab shows, or during a switch", async () => {
    await followSessionCluster(new QueryClient(), "new-context");
    useAppStore.setState({ isSwitchingContext: true });
    await followSessionCluster(new QueryClient(), "colima");
    expect(kubeToast.warning).not.toHaveBeenCalled();
    expect(useAppStore.getState().currentContext).toBe("new-context");
  });
});
