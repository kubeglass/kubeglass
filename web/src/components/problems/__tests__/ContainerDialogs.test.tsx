// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Set image listed only a workload's app containers, and the container
 * fixes fell back to the first app container when the one named wasn't
 * among them, so an OOMKilled native sidecar's memory fix edited the app.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import type * as WorkloadEdit from "@/lib/workload-edit";

const edit = vi.hoisted(() => ({ patch: vi.fn(), reads: 0 }));
const deployment = {
  metadata: { name: "web", namespace: "shop", uid: "d1" },
  spec: { template: { spec: {
    initContainers: [{ name: "migrate", image: "shop-migrate:1" }, { name: "istio-proxy", image: "proxyv2:1.24", restartPolicy: "Always", resources: { requests: { memory: "64Mi" }, limits: { memory: "128Mi" } } }],
    containers: [{ name: "app", image: "shop:1", resources: { limits: { memory: "512Mi" } } }],
  } } },
};
vi.mock("@/lib/workload-edit", async (orig) => ({
  ...(await orig<typeof WorkloadEdit>()),
  // Each read a newer version, as a status write makes.
  getWorkload: () => Promise.resolve({ ...structuredClone(deployment), metadata: { ...deployment.metadata, resourceVersion: String(++edit.reads) } }),
  patchWorkload: (...args: unknown[]) => edit.patch(...args) as Promise<unknown>,
}));
vi.mock("@/components/dialogs/GuardNotices", () => ({ useGuard: () => ({ notices: [] }), GuardNotices: () => null }));
vi.mock("@/hooks/kube-query", async (orig) => ({ ...(await orig<object>()), useReplicaSets: () => ({ data: [] }) }));

import { SetImageDialog } from "@/components/resource-list/SetImageDialog";
import { currentRegistry } from "@/kinds/registry";
import type { Row } from "@/kinds/types";

import { ContainerFixDialog } from "../ContainerFixDialog";

const wrap = (ui: ReactNode) => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>;
const target = { kind: "Deployment", namespace: "shop", name: "web" };

describe("Set image", () => {
  it("lists init containers and native sidecars too, and patches the one changed", async () => {
    edit.patch.mockResolvedValue({});
    const row = { obj: { metadata: { name: "web", namespace: "shop" } } } as Row;
    render(wrap(<SetImageDialog kind={currentRegistry().resolve("deployments")!} row={row} onClose={() => {}} />));
    expect(await screen.findByLabelText("Container app")).toHaveValue("shop:1");
    expect(screen.getByLabelText("Sidecar container istio-proxy")).toHaveValue("proxyv2:1.24");
    fireEvent.change(screen.getByLabelText("Init container migrate"), { target: { value: "shop-migrate:2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and roll out" }));
    await waitFor(() => expect(edit.patch).toHaveBeenCalledTimes(2));
    const edited = edit.patch.mock.calls[0]![2] as typeof deployment;
    expect(edited.spec.template.spec.initContainers[0]!.image).toBe("shop-migrate:2");
    expect(edited.spec.template.spec.containers[0]!.image).toBe("shop:1");
  });
});

describe("A container fix", () => {
  it("edits the native sidecar it is for", async () => {
    edit.patch.mockReset();
    edit.patch.mockResolvedValue({});
    render(wrap(<ContainerFixDialog fix="memory" target={target} container="istio-proxy" open onClose={() => {}} />));
    // Half again the sidecar's 128Mi, not the app's 512Mi.
    expect(await screen.findByLabelText("Memory limit")).toHaveValue("192Mi");
    fireEvent.change(screen.getByLabelText("Memory limit"), { target: { value: "256Mi" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and roll out" }));
    await waitFor(() => expect(edit.patch).toHaveBeenCalled());
    const edited = edit.patch.mock.calls[0]![2] as typeof deployment;
    expect(edited.spec.template.spec.initContainers[1]?.resources?.limits.memory).toBe("256Mi");
    expect(edited.spec.template.spec.containers[0]!.resources.limits.memory).toBe("512Mi");
  });

  // A refetch of the workload (pull to refresh, a reconnect) put the typed values back.
  it("keeps what was typed when the workload is read again, and starts over when it opens again", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ui = (open: boolean) => (
      <QueryClientProvider client={qc}><ContainerFixDialog fix="memory" target={target} container="app" open={open} onClose={() => {}} /></QueryClientProvider>
    );
    const view = render(ui(true));
    const field = await screen.findByLabelText("Memory limit");
    expect(field).toHaveValue("768Mi");
    fireEvent.change(field, { target: { value: "2Gi" } });
    await act(async () => { await qc.invalidateQueries(); });
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(screen.getByLabelText("Memory limit")).toHaveValue("2Gi");
    view.rerender(ui(false));
    view.rerender(ui(true));
    expect(await screen.findByLabelText("Memory limit")).toHaveValue("768Mi");
  });

  it("refuses a container the pod template doesn't have, instead of changing another", async () => {
    render(wrap(<ContainerFixDialog fix="memory" target={target} container="gone" open onClose={() => {}} />));
    expect(await screen.findByText("web's pod template has no container gone, so there is nothing to change here.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Memory limit")).toBeNull();
  });
});

// Esc closed the dialog while it saved, and a refusal then went into the closed dialog, unseen.
describe("While it saves", () => {
  /** A save held until settle is called; the dry run answers at once. */
  function holdSave() {
    let settle!: (e: Error) => void;
    edit.patch.mockReset();
    edit.patch.mockImplementation((_t: unknown, _o: unknown, _e: unknown, dryRun: boolean) => (dryRun ? Promise.resolve({}) : new Promise((_r, reject) => { settle = reject; })));
    return () => settle(new Error("admission webhook denied the request"));
  }

  it("Set image stays open, and says why the save failed", async () => {
    const refuse = holdSave();
    const onClose = vi.fn();
    const row = { obj: { metadata: { name: "web", namespace: "shop" } } } as Row;
    render(wrap(<SetImageDialog kind={currentRegistry().resolve("deployments")!} row={row} onClose={onClose} />));
    fireEvent.change(await screen.findByLabelText("Container app"), { target: { value: "shop:2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and roll out" }));
    await waitFor(() => expect(edit.patch).toHaveBeenCalledTimes(2));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Close dialog" })).toBeDisabled();
    await act(async () => { refuse(); await Promise.resolve(); });
    expect(await screen.findByText(/admission webhook denied/)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("a container fix stays open, and says why the save failed", async () => {
    const refuse = holdSave();
    const onClose = vi.fn();
    render(wrap(<ContainerFixDialog fix="memory" target={target} container="app" open onClose={onClose} />));
    fireEvent.change(await screen.findByLabelText("Memory limit"), { target: { value: "1Gi" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and roll out" }));
    await waitFor(() => expect(edit.patch).toHaveBeenCalledTimes(2));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Close dialog" })).toBeDisabled();
    await act(async () => { refuse(); await Promise.resolve(); });
    expect(await screen.findByText(/admission webhook denied/)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});
