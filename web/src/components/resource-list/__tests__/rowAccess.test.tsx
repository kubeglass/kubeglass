// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PermissionCheck } from "@/types";

const asked: { batches: PermissionCheck[][]; allow: (c: PermissionCheck) => boolean } = vi.hoisted(() => ({ batches: [], allow: () => true }));
vi.mock("@/hooks/security/can-i", () => ({
  askCanI: (checks: PermissionCheck[]) => {
    asked.batches.push(checks);
    return Promise.resolve({ user: "me", results: checks.map((c) => ({ ...c, allowed: asked.allow(c), requiredBinding: "Ask for a RoleBinding." })) });
  },
}));

import { kubeToast } from "@/components/notifications/Toast";
import { scaleAction } from "@/kinds/columns/workloadActions";
import { currentRegistry } from "@/kinds/registry";
import type { Row } from "@/kinds/types";

import { kindNeeds, NEEDS, useKindRowsAccess, useRowAccess, useRowGuard } from "../rowAccess";

const deployments = { ...currentRegistry().resolve("deployments")!, actions: [scaleAction] };
const row = (name: string, namespace: string, cluster?: string): Row => ({ obj: { metadata: { name, namespace } }, cluster });

function client() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

function guard() {
  return renderHook(() => useRowGuard(deployments), { wrapper: client() }).result.current;
}

describe("rowAccess", () => {
  afterEach(() => {
    asked.batches = [];
    asked.allow = () => true;
    vi.restoreAllMocks();
  });

  it("asks every check a kind's rows need in one batch per namespace and cluster", async () => {
    const permitted = guard();
    const rows = [...Array.from({ length: 300 }, (_, i) => row(`web-${i}`, "shop")), row("api", "dev"), row("api", "dev", "prod")];
    expect(await permitted(rows, NEEDS.delete)).toHaveLength(302);
    expect(asked.batches.map((b) => b[0]!.namespace)).toEqual(["shop", "dev", "dev"]);
    // The kind's own actions are in the batch: Scale's update on deployments/scale.
    expect(asked.batches[0]!.map((c) => `${c.verb} ${c.resource}${c.subresource ? `/${c.subresource}` : ""}`)).toEqual(expect.arrayContaining(["delete deployments", "patch deployments", "update deployments/scale", "get pods/log"]));
    // Edit YAML saves with a patch, as Restart does: the same check, asked once.
    expect(asked.batches[0]!.filter((c) => c.resource === "deployments" && !c.subresource).map((c) => c.verb).sort()).toEqual(["delete", "patch"]);
    expect(kindNeeds(deployments).length).toBe(asked.batches[0]!.length);
  });

  it("leaves out the rows the user may not change, says which and what would allow them, and goes on with the others", async () => {
    const refused = vi.spyOn(kubeToast, "refused").mockImplementation(() => {});
    asked.allow = (c) => c.verb !== "delete" || c.namespace !== "shop" || c.name === "web-2";
    const permitted = guard();
    const ok = await permitted([row("web-1", "shop"), row("web-2", "shop"), row("api", "dev")], NEEDS.delete);
    // web-2 is allowed by name, as a Role can name the objects it allows.
    expect(ok.map((r) => r.obj.metadata.name)).toEqual(["web-2", "api"]);
    expect(refused).toHaveBeenCalledWith("You don't have permission to delete deployments", "shop/web-1 is left out; the others go ahead. Ask for a RoleBinding.");
  });

  it("says why when none of them may, and runs nothing", async () => {
    const refused = vi.spyOn(kubeToast, "refused").mockImplementation(() => {});
    asked.allow = (c) => c.subresource !== "scale";
    const permitted = guard();
    expect(await permitted([row("web-1", "shop")], scaleAction.needs)).toEqual([]);
    expect(refused).toHaveBeenCalledWith("You don't have permission to scale deployments", "Ask for a RoleBinding.");
  });

  // A Role names a Deployment's pods, never the Deployment, in pods/log.
  it("doesn't ask about a Deployment's Logs by name: its namespace's answer is the answer", async () => {
    const refused = vi.spyOn(kubeToast, "refused").mockImplementation(() => {});
    asked.allow = (c) => c.subresource !== "log";
    const permitted = guard();
    expect(await permitted([row("web", "shop")], NEEDS.logs)).toEqual([]);
    expect(await permitted([row("web-1", "dev"), row("web-2", "dev")], NEEDS.logs)).toEqual([]);
    expect(refused).toHaveBeenCalledWith("You don't have permission to view pod logs", "Ask for a RoleBinding.");
    const { result } = renderHook(() => useRowAccess(deployments, row("api", "prod")), { wrapper: client() });
    await waitFor(() => expect(result.current(NEEDS.logs).state).toBe("refused"));
    expect(asked.batches.flat().filter((c) => c.name)).toEqual([]);
  });

  // An application's Restart asks ahead for every workload. A view-only user,
  // refused in the namespace, cost one request per workload, and again each
  // time the answers went stale.
  it("asks the objects a namespace refused by name in one batch per kind, namespace and cluster", async () => {
    asked.allow = (c) => c.verb === "get" || c.name === "web-7";
    const statefulSets = currentRegistry().resolve("statefulsets")!;
    const targets = [
      ...Array.from({ length: 40 }, (_, i) => ({ kind: deployments, row: row(`web-${i}`, "shop") })),
      ...Array.from({ length: 10 }, (_, i) => ({ kind: statefulSets, row: row(`db-${i}`, "shop") })),
    ];
    const { result } = renderHook(() => useKindRowsAccess(targets, NEEDS.restart), { wrapper: client() });
    await waitFor(() => expect(result.current.every((a) => a.state !== "unknown")).toBe(true));
    // Two namespace batches, then one by-name batch per kind.
    expect(asked.batches).toHaveLength(4);
    expect(asked.batches.slice(2).map((b) => b.length).sort((a, b) => a - b)).toEqual([10, 40]);
    // web-7 is allowed by name; the rest are refused.
    expect(result.current.filter((a) => a.state === "allowed")).toHaveLength(1);
    expect(result.current[7]!.state).toBe("allowed");
    expect(result.current[45]!.state).toBe("refused");
  });
});
