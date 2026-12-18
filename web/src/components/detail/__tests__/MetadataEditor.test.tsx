// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The labels editor's pencil showed only on a hover no element gave it (and
 * phones never hover), so a value could only be removed and added again;
 * and the X removed a label at once, on a production cluster too, with
 * nothing to take it back.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ patch: vi.fn((_url: string, _body: unknown) => Promise.resolve({})) }));
const asked = vi.hoisted(() => ({ confirm: vi.fn(() => Promise.resolve(true)) }));
const toast = vi.hoisted(() => ({ success: vi.fn(), action: vi.fn(), apiError: vi.fn(), error: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/components/dialogs/ConfirmDialog", async (orig) => ({ ...(await orig<object>()), confirm: asked.confirm }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));

import { useAppStore } from "@/stores/appStore";

import { MetadataEditor } from "../MetadataEditor";

const initialApp = useAppStore.getState();
const PATH = "/api/v1/namespaces/shop/pods/web-1/metadata";

function renderLabels() {
  render(<MetadataEditor kind="labels" entries={{ app: "web", tier: "frontend" }} resourceKind="pods" resourceName="web-1" namespace="shop" guard={{ name: "web-1", namespace: "shop", labels: { app: "web" } }} />);
}

afterEach(() => {
  useAppStore.setState(initialApp, true);
  api.patch.mockClear();
  asked.confirm.mockClear();
  toast.action.mockClear();
});

describe("MetadataEditor", () => {
  it("shows each value's pencil, not only on a hover", () => {
    renderLabels();
    expect(screen.getByRole("button", { name: "Edit app" }).className).not.toMatch(/opacity-0/);
  });

  it("removes a label at once off production, with an Undo that puts its value back", async () => {
    renderLabels();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Remove app" })); });
    expect(asked.confirm).not.toHaveBeenCalled();
    expect(api.patch).toHaveBeenCalledWith(PATH, { labels: { app: null } });
    expect(toast.action).toHaveBeenCalledWith('Removed label "app"', "Undo", expect.any(Function));
    const undo = toast.action.mock.calls[0]![2] as () => void;
    await act(async () => { undo(); });
    expect(api.patch).toHaveBeenLastCalledWith(PATH, { labels: { app: "web" } });
  });

  it("asks first on a cluster marked production, as Apply does, and removes nothing when told no", async () => {
    useAppStore.setState({ currentContext: "prod", clusterMarks: { prod: { production: true } } } as never);
    asked.confirm.mockResolvedValueOnce(false);
    renderLabels();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Remove app" })); });
    expect(asked.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Remove label app from web-1?", guard: { objects: [{ metadata: { name: "web-1", namespace: "shop", labels: { app: "web" } } }] } }));
    expect(api.patch).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Remove app" })); });
    expect(api.patch).toHaveBeenCalledWith(PATH, { labels: { app: null } });
  });
});
