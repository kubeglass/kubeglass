// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { contexts } = vi.hoisted(() => ({ contexts: { data: undefined as { name: string; isCurrent: boolean }[] | undefined, errorUpdatedAt: 0, isPlaceholderData: false } }));
vi.mock("@/hooks/kube-query/resource-hooks", () => ({ useContexts: () => contexts }));

import { usePageCluster } from "@/hooks/cluster/useKnownContext";
import { useAppStore } from "@/stores/appStore";

// What the page asked for, by the cluster it was asked on.
let asked: string[] = [];

/** A page with one query, as a list's: the request takes the abort signal, as apiClient's do. */
function Page() {
  useQuery({
    queryKey: ["pods"],
    queryFn: ({ signal }) => {
      // As apiClient sends it: to the cluster a switch opens, else the one shown.
      const s = useAppStore.getState();
      asked.push((s.isSwitchingContext && s.switchingContextName) || s.currentContext);
      return new Promise<number>((resolve, reject) => {
        const done = setTimeout(() => resolve(1), 50);
        signal.addEventListener("abort", () => {
          clearTimeout(done);
          reject(new Error("aborted"));
        });
      });
    },
    staleTime: 30_000,
  });
  return null;
}

/** The routed page as App keys it: a new cluster gets a new page. */
function Routed() {
  return <div key={`${usePageCluster()}\n/resources`}><Page /></div>;
}

/** A link with ?ctx=, as useUrlScope opens it: switching to its cluster before the page asks for anything. */
function Linked({ to }: { to: string }) {
  useLayoutEffect(() => {
    useAppStore.setState({ isSwitchingContext: true, switchingContextName: to });
  }, [to]);
  return null;
}

function open(link?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => <QueryClientProvider client={client}>{link && <Linked to={link} />}<Routed /></QueryClientProvider>;
  const view = render(tree());
  return () => view.rerender(tree());
}

const settle = () => new Promise((r) => setTimeout(r, 80));

describe("usePageCluster", () => {
  beforeEach(() => {
    asked = [];
    contexts.data = undefined;
    contexts.errorUpdatedAt = 0;
    contexts.isPlaceholderData = false;
    useAppStore.setState({ currentContext: "colima", isSwitchingContext: false, switchingContextName: "" });
  });

  // Every request of the Pods list went out twice at load: the page was keyed
  // by no cluster until the cluster list answered, and then by the one it named,
  // the one the page's requests had named already.
  it("keeps the page when the cluster list comes and names the cluster remembered", async () => {
    const again = open();
    await waitFor(() => expect(asked).toEqual(["colima"]));
    contexts.data = [{ name: "colima", isCurrent: true }, { name: "mk", isCurrent: false }];
    again();
    await settle();
    expect(asked).toEqual(["colima"]);
  });

  it("keeps the page when no cluster was remembered and the list names the session's", async () => {
    useAppStore.setState({ currentContext: "" });
    const again = open();
    await waitFor(() => expect(asked).toEqual([""]));
    contexts.data = [{ name: "colima", isCurrent: true }];
    act(() => { useAppStore.setState({ currentContext: "colima" }); });
    again();
    await settle();
    expect(asked).toEqual([""]);
  });

  it("opens a new page when the list's cluster isn't the one remembered", async () => {
    const again = open();
    await waitFor(() => expect(asked).toEqual(["colima"]));
    contexts.data = [{ name: "colima", isCurrent: false }, { name: "mk", isCurrent: true }];
    act(() => { useAppStore.setState({ currentContext: "mk" }); });
    again();
    await waitFor(() => expect(asked).toEqual(["colima", "mk"]));
  });

  it("opens a new page once for a switch to another cluster", async () => {
    contexts.data = [{ name: "colima", isCurrent: true }, { name: "mk", isCurrent: false }];
    const again = open();
    await waitFor(() => expect(asked).toEqual(["colima"]));
    act(() => { useAppStore.setState({ isSwitchingContext: true, switchingContextName: "mk" }); });
    again();
    await waitFor(() => expect(asked).toHaveLength(2));
    act(() => { useAppStore.setState({ currentContext: "mk", isSwitchingContext: false, switchingContextName: "" }); });
    again();
    await settle();
    expect(asked).toHaveLength(2);
  });

  // A link to another cluster than the one remembered made a new page at once:
  // keyed first by the one remembered, then by the one the link opens.
  it("keeps the page a link to another cluster opens, once the switch is done", async () => {
    const again = open("test-view-only");
    await waitFor(() => expect(asked).toEqual(["test-view-only"]));
    contexts.data = [{ name: "colima", isCurrent: true }, { name: "test-view-only", isCurrent: false }];
    again();
    act(() => { useAppStore.setState({ currentContext: "test-view-only", isSwitchingContext: false, switchingContextName: "" }); });
    again();
    await settle();
    expect(asked).toEqual(["test-view-only"]);
  });

  it("opens a new page when the switch a link asked for fails", async () => {
    const again = open("test-view-only");
    await waitFor(() => expect(asked).toEqual(["test-view-only"]));
    contexts.data = [{ name: "colima", isCurrent: true }, { name: "test-view-only", isCurrent: false }];
    act(() => { useAppStore.setState({ isSwitchingContext: false, switchingContextName: "" }); });
    again();
    await waitFor(() => expect(asked).toEqual(["test-view-only", "colima"]));
  });

  // The cluster remembered left the kubeconfig, and the server's list names another.
  it("opens a new page when the cluster remembered isn't in the list", async () => {
    useAppStore.setState({ currentContext: "gone" });
    const again = open();
    await waitFor(() => expect(asked).toEqual(["gone"]));
    contexts.data = [{ name: "colima", isCurrent: true }];
    act(() => { useAppStore.setState({ currentContext: "colima" }); });
    again();
    await waitFor(() => expect(asked).toEqual(["gone", "colima"]));
  });
});
