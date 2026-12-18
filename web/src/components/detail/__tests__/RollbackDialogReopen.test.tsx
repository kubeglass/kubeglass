// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A Deployment's page keeps its Roll back dialog mounted. After a roll back
 * to revision 1, which the controller numbers 4 again, the dialog opened on
 * revision 1, which no longer existed, and offered to roll back to it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

const rs = (revision: number, image: string) => ({
  metadata: { name: `web-${image}`, annotations: { "deployment.kubernetes.io/revision": String(revision) }, ownerReferences: [{ kind: "Deployment", name: "web" }] },
  spec: { template: { spec: { containers: [{ name: "app", image }] } } },
});
const sets = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("@/hooks/kube-query", () => ({ useReplicaSets: () => ({ isLoading: false, data: sets.list }) }));
vi.mock("@/components/dialogs/GuardNotices", () => ({ useGuard: () => ({ notices: [] }), GuardNotices: () => null }));
const post = vi.hoisted(() => vi.fn(() => Promise.resolve({})));
vi.mock("@/lib/api", () => ({ apiClient: { post }, P: encodeURIComponent }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { success: vi.fn(), apiError: vi.fn() } }));

import { RollbackDialog } from "../RollbackDialog";

function Page({ current }: { current: number }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Roll back…</button>
      <RollbackDialog open={open} onClose={() => setOpen(false)} namespace="shop" name="web" currentRevision={current} onDone={() => {}} />
    </>
  );
}

describe("RollbackDialog opened again", () => {
  it("starts on the newest earlier revision there is, not the one picked last time, and reads the ReplicaSets again", async () => {
    sets.list = [rs(3, "web:3"), rs(2, "web:2"), rs(1, "web:1")];
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const { rerender } = render(<QueryClientProvider client={client}><Page current={3} /></QueryClientProvider>);
    fireEvent.click(screen.getByRole("radio", { name: /Revision 1/ }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Roll back to 1" })); });
    expect(post).toHaveBeenCalledWith("/api/v1/namespaces/shop/deployments/web/rollback", { revision: 1 });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["replicasets"] });

    // The controller gives revision 1's ReplicaSet the next number.
    sets.list = [rs(4, "web:1"), rs(3, "web:3"), rs(2, "web:2")];
    rerender(<QueryClientProvider client={client}><Page current={4} /></QueryClientProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Roll back…" }));
    expect(screen.getByRole("radio", { name: /Revision 3/ })).toBeChecked();
    expect(screen.getByRole("button", { name: "Roll back to 3" })).toBeEnabled();
  });
});
