// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The YAML tab's outline and reference chips said a line and went nowhere,
 * and the outline read the server's copy, not the edits.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

const deployment = {
  apiVersion: "apps/v1", kind: "Deployment",
  metadata: { name: "web", namespace: "shop", uid: "d1" },
  spec: { replicas: 1, selector: { matchLabels: { app: "web" } }, template: { metadata: { labels: { app: "web" } }, spec: { serviceAccountName: "web-sa", containers: [{ name: "web", image: "nginx:alpine" }] } } },
};
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
interface EditorProps { revealRequest?: { line: number; n: number }; onTextChange?: (text: string) => void }
const editor = vi.hoisted((): { props: EditorProps } => ({ props: {} }));
vi.mock("@/components/editor/YamlEditor", () => ({
  YamlEditor: (props: EditorProps) => {
    editor.props = props;
    return <div data-testid="yaml-editor" />;
  },
}));

import { detailRoute } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import { useAppStore } from "@/stores/appStore";

import { ResourceDetailPage } from "../ResourceDetailPage";

describe("The YAML tab's outline and references", () => {
  it("move the editor to the line of the entry or reference clicked, and follow the edits", async () => {
    useAppStore.setState({ currentContext: "dev" });
    api.get.mockImplementation((path: string) => Promise.resolve(path.split("?")[0]!.endsWith("/namespaces/shop/deployments/web") ? { data: deployment } : undefined));
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/resources/deployments/shop/web?tab=yaml"]}>
          <ResourceDetailPage route={detailRoute(currentRegistry().resolve("deployments")!, "shop", "web")} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Show outline" }));
    fireEvent.click(screen.getByRole("treeitem", { name: "kind" }));
    expect(editor.props.revealRequest).toEqual({ line: 2, n: 1 });
    const chip = screen.getByRole("button", { name: /web-sa/ });
    fireEvent.click(chip);
    expect(editor.props.revealRequest?.n).toBe(2);
    expect(editor.props.revealRequest?.line).toBeGreaterThan(2);
    expect(screen.queryByText(/Alt\+F12/)).toBeNull();
    act(() => editor.props.onTextChange?.("apiVersion: apps/v1\nkind: Deployment\nedited: true\n"));
    expect(await screen.findByRole("treeitem", { name: "edited" })).toBeInTheDocument();
  });
});
