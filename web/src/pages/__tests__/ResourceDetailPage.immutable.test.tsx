// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The YAML tab of an immutable ConfigMap or Secret offered Apply, and the
 * server refused every edit to its data with a 422.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PermissionCheck } from "@/types";

const objects: Record<string, unknown> = {
  "configmaps/settings": { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "settings", namespace: "shop", uid: "c1" }, immutable: true, data: { LEVEL: "info" } },
  "configmaps/flags": { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "flags", namespace: "shop", uid: "c2" }, data: { NEW_UI: "on" } },
  "secrets/token": { apiVersion: "v1", kind: "Secret", metadata: { name: "token", namespace: "shop", uid: "s1" }, immutable: true, type: "Opaque", data: { token: "c2VjcmV0" } },
};

const api = vi.hoisted(() => ({
  get: vi.fn((url: string): Promise<unknown> => {
    if (url.includes("/authz/whoami")) return Promise.resolve({ data: { user: "bob", groups: [] } });
    const hit = Object.keys(objects).find((k) => url.split("?")[0]!.endsWith(`/namespaces/shop/${k}`));
    return hit ? Promise.resolve({ data: objects[hit] }) : new Promise(() => {});
  }),
  post: vi.fn((url: string, body: { checks?: PermissionCheck[] }) =>
    Promise.resolve(url.includes("/authz/can-i") ? { data: { user: "bob", results: (body.checks ?? []).map((c) => ({ ...c, allowed: true })) } } : {})),
  put: vi.fn(),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
// A textarea stands in for Monaco.
vi.mock("@/components/editor/lazyMonaco", () => ({
  MonacoEditor: ({ value }: { value: string }) => <textarea aria-label="editor" value={value} readOnly />,
  DiffEditor: () => null,
}));

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";

import { ResourceDetailPage } from "../ResourceDetailPage";

function renderYaml(resource: "configmaps" | "secrets", name: string) {
  const kind = currentRegistry().resolve(resource)!;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[`/resources/${resource}/shop/${name}?tab=yaml&view=edit`]}>
        <ResourceDetailPage route={detailRoute(kind, "shop", name)} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("ResourceDetailPage YAML of an immutable object", () => {
  beforeEach(() => api.put.mockReset());

  it("is read-only, says the ConfigMap must be deleted and created again to change, and has no Apply", async () => {
    renderYaml("configmaps", "settings");
    expect(await screen.findByText("This ConfigMap is immutable, so its data can't be changed. To change it, delete it and create it again.")).toBeInTheDocument();
    expect(screen.getByText("Read-only")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Apply/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Validate/ })).toBeNull();
  });

  it("says the same of an immutable Secret", async () => {
    renderYaml("secrets", "token");
    expect(await screen.findByText("This Secret is immutable, so its data can't be changed. To change it, delete it and create it again.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Apply/ })).toBeNull();
  });

  it("leaves a ConfigMap that isn't immutable to edit and apply", async () => {
    renderYaml("configmaps", "flags");
    await screen.findByRole("textbox", { name: "editor" });
    await waitFor(() => expect(screen.getByRole("button", { name: /Apply/ })).toBeInTheDocument());
    expect(screen.queryByText(/is immutable/)).toBeNull();
  });
});
