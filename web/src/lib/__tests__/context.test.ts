// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { keepPreviousData, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

const { put, confirm } = vi.hoisted(() => ({ put: vi.fn(async () => ({})), confirm: vi.fn() }));
vi.mock("@/lib/api", () => ({ apiClient: { put } }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { apiError: vi.fn() } }));
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirm }));

import { tabContext } from "@/lib/cluster-marks";
import { switchContext } from "@/lib/context";
import { setLeaveGuard } from "@/lib/leave-guard";
import { useAppStore } from "@/stores/appStore";

describe("switchContext", () => {
  // Without any health answer the page reads "connecting", and the Connecting cover hid the kept page.
  it("brings back a cluster's healthy health answer, so its kept page shows at once", async () => {
    useAppStore.setState({ currentContext: "b", impersonation: null } as never);
    const client = new QueryClient();
    client.setQueryData(["healthz"], { healthy: true });
    await switchContext("a", client);
    client.setQueryData(["healthz"], { healthy: false, reason: "cluster" });
    await switchContext("b", client);
    expect(client.getQueryData(["healthz"])).toEqual({ healthy: true });
    // A check that just failed once (rechecking) isn't kept either.
    client.setQueryData(["healthz"], { healthy: true, rechecking: true });
    await switchContext("a", client);
    await switchContext("b", client);
    expect(client.getQueryData(["healthz"])).toBeUndefined();
  });

  // The header said the cluster wasn't answering, and queries waited, until the next check answered.
  it("doesn't bring back a cluster's old health answer on the way back to it", async () => {
    useAppStore.setState({ currentContext: "b", impersonation: null } as never);
    const client = new QueryClient();
    client.setQueryData(["healthz"], { healthy: false, reason: "cluster", failures: 3 });
    client.setQueryData(["dashboard-summary"], { dots: "b's" });
    await switchContext("a", client);
    client.setQueryData(["healthz"], { healthy: true });
    await switchContext("b", client);
    expect(client.getQueryData<{ healthy: boolean }>(["healthz"])?.healthy).not.toBe(false);
    // The rest of b's cache is kept.
    expect(client.getQueryData(["dashboard-summary"])).toEqual({ dots: "b's" });
  });

  it("leaves an open page nothing of the last cluster to show while the new one loads", async () => {
    useAppStore.setState({ currentContext: "colima" });
    const client = new QueryClient();
    let answer = { dots: "colima's" };
    const observer = new QueryObserver(client, { queryKey: ["dashboard-summary"], queryFn: () => answer, placeholderData: keepPreviousData, staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual({ dots: "colima's" }));

    let release: () => void = () => {};
    answer = { dots: "mk's" };
    observer.setOptions({ queryKey: ["dashboard-summary"], queryFn: () => new Promise((r) => { release = () => r(answer); }), placeholderData: keepPreviousData, staleTime: Infinity });
    await switchContext("mk", client);

    expect(useAppStore.getState().currentContext).toBe("mk");
    // While mk's answer is on its way the page has no data, rather than colima's as a placeholder.
    expect(observer.getCurrentResult().data).toBeUndefined();
    await vi.waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(true));
    expect(observer.getCurrentResult().data).toBeUndefined();
    release();
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual({ dots: "mk's" }));
    unsubscribe();
  });

  // A poll answered while the switch was under way went to the new cluster
  // but was kept as the old one's, and came back as its rows later.
  it("keeps for the cluster left only what was read before the switch", async () => {
    useAppStore.setState({ currentContext: "colima", contextConfirmed: true });
    const client = new QueryClient();
    client.setQueryData(["pods", "shop"], ["colima's pod"]);
    put.mockImplementationOnce(async () => {
      // Read meanwhile: from mk, under the key the page shows.
      client.setQueryData(["pods", "shop"], ["mk's pod"]);
      return {};
    });
    await switchContext("mk", client);
    put.mockImplementationOnce(async () => ({}));
    await switchContext("colima", client);
    expect(client.getQueryData(["pods", "shop"])).toEqual(["colima's pod"]);
  });

  // The switch ends Act As, so what was read as the identity it took
  // would come back as yours.
  it("keeps nothing for a cluster left while Act As is on", async () => {
    useAppStore.setState({ currentContext: "colima", contextConfirmed: true, impersonation: { user: "jane", groups: [] } });
    const client = new QueryClient();
    client.setQueryData(["secrets", "shop"], ["what jane may see"]);
    await switchContext("mk", client);
    expect(useAppStore.getState().impersonation).toBeNull();
    await switchContext("colima", client);
    expect(client.getQueryData(["secrets", "shop"])).toBeUndefined();

    // Left as yourself, it is kept as before.
    client.setQueryData(["secrets", "shop"], ["what you may see"]);
    await switchContext("mk", client);
    await switchContext("colima", client);
    expect(client.getQueryData(["secrets", "shop"])).toEqual(["what you may see"]);
  });

  // Secret values a page asked for, such as a Helm manifest's, are for
  // that page only.
  it("keeps no Secret values for the cluster left", async () => {
    useAppStore.setState({ currentContext: "colima", contextConfirmed: true, impersonation: null });
    const client = new QueryClient();
    const observer = new QueryObserver(client, { queryKey: ["helm-release", "apps", "web", 0, "values"], queryFn: () => ({ manifest: "password: hunter2" }), meta: { secretValues: true }, staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBeDefined());
    client.setQueryData(["helm-release", "apps", "web", 0], { manifest: "password: sha256:0c6e7b1f0a42" });
    unsubscribe();
    await switchContext("mk", client);
    await switchContext("colima", client);
    expect(client.getQueryData(["helm-release", "apps", "web", 0, "values"])).toBeUndefined();
    expect(client.getQueryData(["helm-release", "apps", "web", 0])).toEqual({ manifest: "password: sha256:0c6e7b1f0a42" });
  });

  // A link's switch as the app opens (hooks/ui/useUrlScope) starts before
  // the page asks for anything, so each read already went to the cluster
  // it opens: reading them all again sent every request twice.
  it("reads nothing again after a switch that began before the page asked for anything", async () => {
    useAppStore.setState({ currentContext: "", contextConfirmed: false, impersonation: null, isSwitchingContext: true, switchingContextName: "open-b" });
    const client = new QueryClient();
    client.setQueryData(["contexts"], [{ name: "open-a", isCurrent: true }, { name: "open-b", isCurrent: false }]);
    let reads = 0;
    const observer = new QueryObserver(client, { queryKey: ["pods"], queryFn: () => { reads++; return ["open-b's pod"]; }, staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(["open-b's pod"]));

    expect(await switchContext("open-b", client, { opened: true })).toBe(true);
    await new Promise((r) => setTimeout(r, 20));

    expect(reads).toBe(1);
    expect(observer.getCurrentResult().data).toEqual(["open-b's pod"]);
    // The cluster list names the one the session is on now, without asking again.
    expect(client.getQueryData(["contexts"])).toEqual([{ name: "open-a", isCurrent: false }, { name: "open-b", isCurrent: true }]);
    expect(useAppStore.getState()).toMatchObject({ currentContext: "open-b", isSwitchingContext: false, contextConfirmed: true });
    unsubscribe();
  });

  // What the cache holds then was read from the cluster opened, not the
  // one the browser remembered.
  it("keeps nothing for the cluster the browser remembered when a link opened another", async () => {
    useAppStore.setState({ currentContext: "kept-a", contextConfirmed: false, impersonation: null, isSwitchingContext: true, switchingContextName: "kept-b" });
    const client = new QueryClient();
    client.setQueryData(["pods"], ["kept-b's pod"]);
    await switchContext("kept-b", client, { opened: true });
    await switchContext("kept-a", client);
    expect(client.getQueryData(["pods"])).toBeUndefined();
  });

  it("reads each query once switching back to a cluster whose data was kept", async () => {
    useAppStore.setState({ currentContext: "back-a", contextConfirmed: true, impersonation: null, isSwitchingContext: false, switchingContextName: "" });
    const client = new QueryClient();
    let reads = 0;
    let aborted = 0;
    const observer = new QueryObserver(client, {
      queryKey: ["nodes"],
      queryFn: ({ signal }) => {
        reads++;
        signal.addEventListener("abort", () => aborted++);
        return new Promise<string[]>((r) => setTimeout(() => r([`node ${reads}`]), 5));
      },
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => {});
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBeDefined());
    await switchContext("back-b", client);
    await vi.waitFor(() => expect(reads).toBe(2));
    await vi.waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(false));

    await switchContext("back-a", client);
    await vi.waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(false));
    await new Promise((r) => setTimeout(r, 20));

    expect(reads).toBe(3);
    expect(aborted).toBe(0);
    unsubscribe();
  });

  // The page opens again as a switch starts (App: usePageCluster), and
  // what it reads then goes to the cluster switched to: it was canceled
  // when the switch ended and read again.
  it("keeps what is being read for the cluster switched to while the switch runs", async () => {
    useAppStore.setState({ currentContext: "mid-a", contextConfirmed: true, impersonation: null, isSwitchingContext: false, switchingContextName: "" });
    const client = new QueryClient();
    let reads = 0;
    let aborted = 0;
    let release = () => {};
    const observer = new QueryObserver(client, {
      queryKey: ["jobs"],
      queryFn: ({ signal }) => {
        reads++;
        signal.addEventListener("abort", () => aborted++);
        if (reads === 1) return ["mid-a's job"];
        return new Promise<string[]>((r) => { release = () => r(["mid-b's job"]); });
      },
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => {});
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(["mid-a's job"]));
    put.mockImplementationOnce(async () => {
      // The page, opened again, reads its list: for mid-b, which the switch names.
      void client.refetchQueries({ queryKey: ["jobs"] });
      return {};
    });

    await switchContext("mid-b", client);
    await new Promise((r) => setTimeout(r, 20));
    // Nothing of mid-a's shows while mid-b's answer is on its way.
    expect(observer.getCurrentResult().data).toBeUndefined();
    release();
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(["mid-b's job"]));
    expect(reads).toBe(2);
    expect(aborted).toBe(0);
    unsubscribe();
  });

  it("opens the cluster on the namespace it is given, not first on the one it last showed", async () => {
    useAppStore.setState({ currentContext: "ns-a", currentNamespace: "all", namespaceByContext: { "ns-b": "blog" }, contextConfirmed: true, impersonation: null, isSwitchingContext: false });
    const shown: string[] = [];
    const stop = useAppStore.subscribe((s) => shown.push(`${s.currentContext} ${s.currentNamespace}`));
    await switchContext("ns-b", new QueryClient(), { namespace: "shop" });
    stop();
    expect(shown).not.toContain("ns-b blog");
    expect(useAppStore.getState()).toMatchObject({ currentContext: "ns-b", currentNamespace: "shop" });
    expect(useAppStore.getState().namespaceByContext["ns-b"]).toBe("shop");
  });

  it("refetches without naming the old cluster, which the moved session would refuse", async () => {
    useAppStore.setState({ currentContext: "colima", contextConfirmed: true });
    const client = new QueryClient();
    const named: (string | undefined)[] = [];
    const observer = new QueryObserver(client, { queryKey: ["pods"], queryFn: () => { named.push(tabContext()); return []; }, staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    await vi.waitFor(() => expect(named).toEqual(["colima"]));

    await switchContext("mk", client);

    await vi.waitFor(() => expect(named).toHaveLength(2));
    // The refetch goes out after the server put the session on mk.
    expect(named[1]).not.toBe("colima");
    expect(tabContext()).toBe("mk");
    unsubscribe();
  });
});

/**
 * The cluster switcher, the palette's :ctx and its every-cluster results,
 * the Clusters page's Switch, the "didn't answer" panel's Switch buttons, a
 * link with another ctx and the Overview's cluster chips all switch here:
 * an object's page with unsaved work closes on the switch, so it asks first.
 */
describe("switchContext with unsaved work on the page", () => {
  const discarded = vi.fn();
  const editing = () => setLeaveGuard("yaml", {
    page: "p1", tab: "yaml",
    ask: { title: "Discard your YAML edits?", description: "Your edits to web aren't applied yet.", confirmLabel: "Discard edits", cancelLabel: "Keep editing" },
    onDiscard: discarded,
  });
  afterEach(() => {
    setLeaveGuard("yaml", null);
    confirm.mockReset();
    put.mockClear();
    discarded.mockReset();
  });

  it("stays on the cluster, and doesn't ask the server, when the user keeps the edits", async () => {
    useAppStore.setState({ currentContext: "colima" });
    editing();
    confirm.mockResolvedValue(false);
    expect(await switchContext("mk", new QueryClient())).toBe(false);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Discard your YAML edits?", confirmLabel: "Discard edits" }));
    expect(put).not.toHaveBeenCalled();
    expect(discarded).not.toHaveBeenCalled();
    expect(useAppStore.getState().currentContext).toBe("colima");
    expect(useAppStore.getState().isSwitchingContext).toBe(false);
  });

  it("drops the edits and switches once the user lets them go", async () => {
    useAppStore.setState({ currentContext: "colima" });
    editing();
    confirm.mockResolvedValue(true);
    expect(await switchContext("mk", new QueryClient())).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(discarded).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith("/api/v1/contexts/mk/switch");
    expect(useAppStore.getState().currentContext).toBe("mk");
  });

  it("asks nothing when there is nothing to lose", async () => {
    useAppStore.setState({ currentContext: "colima" });
    expect(await switchContext("mk", new QueryClient())).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
});
