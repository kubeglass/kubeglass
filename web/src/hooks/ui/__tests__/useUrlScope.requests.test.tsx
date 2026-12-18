// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a page asks for as the app opens on a link with ?ctx= and ?ns=:
 * each list once, for the link's cluster and namespace. useUrlScope and
 * switchContext run as they are; the server is a session on a cluster that
 * a switch moves.
 */
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { server } = vi.hoisted(() => ({ server: { session: "dev", names: ["dev", "prod"] } }));

vi.mock("@/lib/api", () => ({
  apiClient: {
    put: vi.fn(async (path: string) => {
      server.session = decodeURIComponent(path.split("/")[4]!);
      return {};
    }),
  },
}));
vi.mock("@/hooks/kube-query", async () => {
  const { useQuery: query } = await import("@tanstack/react-query");
  return {
    useContexts: () => query({ queryKey: ["contexts"], queryFn: async () => server.names.map((name) => ({ name, cluster: name, isCurrent: name === server.session })), staleTime: 30_000 }),
  };
});
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { error: vi.fn(), apiError: vi.fn() } }));

import { useContexts } from "@/hooks/kube-query";
import { switchingTo, tabContext } from "@/lib/cluster-marks";
import { useAppStore } from "@/stores/appStore";

import { useUrlScope } from "../useUrlScope";

/** Each read of the page's list: its namespace, and the cluster it reached. */
let reads: string[] = [];

/** The cluster a read reaches: the one it names, else the session's. */
function reached(): string {
  return switchingTo("/api/v1/objects/_core/v1/pods", "GET") ?? tabContext() ?? server.session;
}

/** A list page: the pods of the current namespace. */
function PodsPage() {
  const ns = useAppStore((s) => s.currentNamespace);
  useQuery({
    queryKey: ["pods", ns],
    queryFn: async () => {
      reads.push(`${ns} on ${reached()}`);
      await new Promise((r) => setTimeout(r, 5));
      return [];
    },
  });
  return null;
}

/** App's useServerContextSync: the UI follows the server's cluster once the list is in. */
function useServerContextSync() {
  const { data } = useContexts();
  const serverContext = data?.find((c) => c.isCurrent)?.name;
  const shown = useAppStore((s) => s.currentContext);
  useEffect(() => {
    const store = useAppStore.getState();
    if (store.isSwitchingContext) return;
    if (serverContext && serverContext !== shown) store.setCurrentContext(serverContext);
    if (data && !store.contextConfirmed) store.setContextConfirmed(true);
  }, [serverContext, shown, data]);
}

function Shell() {
  useServerContextSync();
  useUrlScope();
  return <PodsPage />;
}

async function open(url: string) {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <Shell />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
}

describe("opening the app on a link", () => {
  beforeEach(() => {
    reads = [];
    server.session = "dev";
    server.names = ["dev", "prod"];
    useAppStore.setState({
      currentContext: "", currentNamespace: "all", namespaceByContext: { prod: "kube-system" }, recentNamespaces: {}, namespacesByUse: {}, kubeconfigNamespaces: {},
      clusterMarks: {}, contextConfirmed: false, isSwitchingContext: false, switchingContextName: "", impersonation: null,
    });
  });

  it("lists the link's namespace once, on the link's cluster", async () => {
    await open("/resources/pods?ctx=prod&ns=shop");
    expect(reads).toEqual(["shop on prod"]);
    expect(useAppStore.getState()).toMatchObject({ currentContext: "prod", currentNamespace: "shop", isSwitchingContext: false });
  });

  it("lists the link's namespace once when the browser remembers another cluster and namespace", async () => {
    useAppStore.setState({ currentContext: "dev", currentNamespace: "blog", namespaceByContext: { dev: "blog", prod: "kube-system" } });
    await open("/resources/pods?ctx=prod&ns=shop");
    expect(reads).toEqual(["shop on prod"]);
    // The namespace remembered for dev stays dev's.
    expect(useAppStore.getState().namespaceByContext).toMatchObject({ dev: "blog", prod: "shop" });
  });

  it("lists the link's namespace once on the session's cluster when the link names that one", async () => {
    await open("/resources/pods?ctx=dev&ns=shop");
    expect(reads).toEqual(["shop on dev"]);
    expect(useAppStore.getState()).toMatchObject({ currentContext: "dev", currentNamespace: "shop" });
  });

  // Every namespace's pods came first, then the link's.
  it("lists the namespace of a link that names no cluster once, on the session's cluster", async () => {
    await open("/resources/pods?ns=shop");
    expect(reads).toEqual(["shop on dev"]);
    expect(useAppStore.getState()).toMatchObject({ currentContext: "dev", currentNamespace: "shop" });
    expect(useAppStore.getState().namespaceByContext.dev).toBe("shop");
  });

  it("opens a link without a namespace on the namespace the cluster last showed", async () => {
    useAppStore.setState({ namespaceByContext: { dev: "blog" } });
    await open("/resources/pods?ctx=prod");
    expect(useAppStore.getState()).toMatchObject({ currentContext: "prod", currentNamespace: "all" });
    expect(reads.at(-1)).toBe("all on prod");
  });
});
