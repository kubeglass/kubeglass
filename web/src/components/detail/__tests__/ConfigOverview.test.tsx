// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiModule from "@/lib/api";
import { bytesToBase64 } from "@/lib/config-values";
import type { Secret } from "@/types/kubernetes";

import { ConfigOverview } from "../ConfigOverview";

const { get, put, canI, confirm, toastError } = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
  canI: vi.fn(),
  confirm: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, apiClient: { ...actual.apiClient, get, put } };
});
vi.mock("@/hooks/security/useCanI", () => ({ useCanI: canI }));
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirm }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { success: vi.fn(), error: toastError, apiError: vi.fn() } }));

const b64 = (s: string) => bytesToBase64(new TextEncoder().encode(s));

const redacted = (extra: Record<string, unknown> = {}): unknown => ({
  metadata: { name: "db-creds", namespace: "shop" },
  data: { password: "REDACTED" },
  ...extra,
});

function renderOverview(kind: string, data: unknown) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ConfigOverview kind={kind} data={data as Secret} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("ConfigOverview values", () => {
  beforeEach(() => {
    canI.mockReturnValue(true);
    put.mockResolvedValue({ data: {} });
    confirm.mockResolvedValue(true);
    get.mockResolvedValue({ data: { ...(redacted() as object), data: { password: b64("hunter2") } } });
  });

  it("edits a Secret's values from what is saved now", async () => {
    renderOverview("secret", redacted());
    fireEvent.click(screen.getByRole("button", { name: "Edit values" }));
    fireEvent.click(await screen.findByRole("button", { name: "Show the value of password" }));
    expect(screen.getByRole("textbox", { name: "Value of password" })).toHaveValue("hunter2");
    expect(get).toHaveBeenCalledWith("/api/v1/namespaces/shop/secrets/db-creds?showValues=true");
    expect(screen.queryByRole("button", { name: "Edit values" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: "Edit values" })).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("offers no editing without patch on the object, which the save sends", () => {
    canI.mockReturnValue(false);
    renderOverview("secret", redacted());
    expect(screen.queryByRole("button", { name: "Edit values" })).toBeNull();
    expect(canI).toHaveBeenCalledWith({ verb: "patch", group: "", resource: "secrets", namespace: "shop", name: "db-creds" });
  });

  it("doesn't open the editor when the values come back redacted", async () => {
    get.mockResolvedValue({ data: redacted() });
    renderOverview("secret", redacted());
    fireEvent.click(screen.getByRole("button", { name: "Edit values" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("You can see this Secret's keys but not its values."));
    expect(screen.queryByText("Editing values")).toBeNull();
    expect(screen.getByRole("button", { name: "Edit values" })).toBeTruthy();
  });

  // The page's copy may come from a watch event that left out the
  // last-applied annotation; a full replace of it would drop that.
  it("edits a ConfigMap from a fresh read, keeping what the page's copy lacks", async () => {
    const lastApplied = { "kubectl.kubernetes.io/last-applied-configuration": "{\"data\":{\"a\":\"1\"}}" };
    const slim = { metadata: { name: "web", namespace: "shop" }, data: { a: "1" } };
    get.mockResolvedValue({ data: { apiVersion: "v1", kind: "ConfigMap", metadata: { ...slim.metadata, resourceVersion: "9", annotations: lastApplied }, data: { a: "1" } } });
    renderOverview("configmap", slim);
    fireEvent.click(screen.getByRole("button", { name: "Edit values" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Value of a" }), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: /^Apply/ }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect(get).toHaveBeenCalledWith("/api/v1/namespaces/shop/configmaps/web");
    const sent = JSON.parse((put.mock.calls[1]![1] as { yaml: string }).yaml) as { metadata: { annotations: Record<string, string>; resourceVersion: string }; data: Record<string, string> };
    expect(sent.metadata.annotations).toEqual(lastApplied);
    expect(sent.metadata.resourceVersion).toBe("9");
    expect(sent.data).toEqual({ a: "2" });
  });

  it("says why an immutable Secret can't be edited", () => {
    renderOverview("secret", redacted({ immutable: true }));
    expect(screen.queryByRole("button", { name: "Edit values" })).toBeNull();
    expect(screen.getByText("This Secret is immutable, so its values can't be edited.")).toBeTruthy();
  });

  it("lists a ConfigMap's binaryData by size", () => {
    renderOverview("configmap", {
      metadata: { name: "web", namespace: "shop" },
      data: { "nginx.conf": "worker_processes 1;" },
      binaryData: { "logo.png": bytesToBase64(new Uint8Array(2048)) },
    });
    expect(screen.getByText("logo.png")).toBeTruthy();
    expect(screen.getByText("Binary, 2 KiB")).toBeTruthy();
  });
});
