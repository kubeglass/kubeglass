// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A node's two taints of one key (dedicated:NoSchedule and :NoExecute) had
 * X buttons of the same name, and either removed both; and a NoExecute
 * taint, which evicts the node's pods, went on with one click.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ delete: vi.fn((_url: string) => Promise.resolve({})), post: vi.fn((_url: string, _body: unknown) => Promise.resolve({})) }));
const asked = vi.hoisted(() => ({ confirm: vi.fn((_o: unknown) => Promise.resolve(true)) }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/components/dialogs/ConfirmDialog", async (orig) => ({ ...(await orig<object>()), confirm: asked.confirm }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { success: vi.fn(), error: vi.fn(), apiError: vi.fn() } }));

import { TaintEditor } from "../TaintEditor";

const taints = [
  { key: "dedicated", value: "gpu", effect: "NoSchedule" },
  { key: "dedicated", value: "gpu", effect: "NoExecute" },
  { key: "node-role.kubernetes.io/control-plane", effect: "NoSchedule" },
];

afterEach(() => {
  api.delete.mockClear();
  api.post.mockClear();
  asked.confirm.mockClear();
});

describe("TaintEditor", () => {
  it("names each taint's X by the whole taint, and removes only that one, without asking", async () => {
    render(<TaintEditor nodeName="gpu-1" taints={taints} />);
    expect(screen.getByText("node-role.kubernetes.io/control-plane:NoSchedule")).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Remove taint dedicated=gpu:NoExecute" })); });
    expect(asked.confirm).not.toHaveBeenCalled();
    expect(api.delete).toHaveBeenCalledWith("/api/v1/nodes/gpu-1/taint/dedicated?effect=NoExecute");
  });

  async function addTaint(effect: string) {
    fireEvent.click(screen.getByRole("button", { name: "Add taint" }));
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "maintenance" } });
    fireEvent.change(screen.getByLabelText("Effect"), { target: { value: effect } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Add" })); });
  }

  it("asks before adding a NoExecute taint, saying it evicts the pods that don't tolerate it", async () => {
    asked.confirm.mockResolvedValueOnce(false);
    render(<TaintEditor nodeName="gpu-1" taints={[]} />);
    await addTaint("NoExecute");
    expect(asked.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: "Add taint maintenance:NoExecute to gpu-1?",
      description: expect.stringMatching(/evicted at once/),
    }));
    expect(api.post).not.toHaveBeenCalled();
  });

  it("adds a NoSchedule taint at once, as Cordon's milder sibling", async () => {
    render(<TaintEditor nodeName="gpu-1" taints={[]} />);
    await addTaint("NoSchedule");
    expect(asked.confirm).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledWith("/api/v1/nodes/gpu-1/taint", { key: "maintenance", value: undefined, effect: "NoSchedule" });
  });
});
