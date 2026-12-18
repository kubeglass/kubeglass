// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * On All namespaces, a phone's rows and a list beside the side pane left
 * the namespace out: two Deployments named web, in dev and in prod, read
 * the same.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { currentRegistry } from "@/kinds/registry";
import type { Row } from "@/kinds/types";

import { ResourceList } from "../ResourceList";

const kind = currentRegistry().resolve("deployments")!;
const deploy = (ns: string, ready: string): Row => ({
  obj: { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web", namespace: ns, uid: `web-${ns}`, creationTimestamp: new Date().toISOString() } },
  summary: { tone: "ok", state: "Available", ready },
});

function renderList(props: { compact: boolean; besidePane?: boolean; showNamespace?: boolean }) {
  render(
    <QueryClientProvider client={new QueryClient()}>
    <MemoryRouter>
      <ResourceList
        kind={kind}
        rows={[deploy("dev", "1/1"), deploy("prod", "3/3")]}
        columns={kind.columns ?? []}
        showNamespace={props.showNamespace ?? true}
        showStatus
        sort={{ column: "name", dir: "asc" } as never}
        onSort={() => {}}
        selected={new Set()}
        onToggle={() => {}}
        onToggleAll={() => {}}
        focusedKey={undefined}
        onFocus={() => {}}
        actions={{ can: { logs: false, shell: false, restart: false, delete: false }, kindActions: [], canShell: () => false, may: () => false } as never}
        compact={props.compact}
        besidePane={props.besidePane}
        rowMenu={() => []}
        onContextMenu={() => {}}
      />
    </MemoryRouter>
    </QueryClientProvider>,
  );
  return screen.getAllByRole("row").filter((r) => r.textContent?.includes("web"));
}

// jsdom lays nothing out: the list is as wide as a list beside the pane.
const sizes = ["offsetHeight", "offsetWidth", "clientWidth"].map((p) => [p, Object.getOwnPropertyDescriptor(HTMLElement.prototype, p)] as const);
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 560 });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 560 });
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as never);
});
afterAll(() => {
  for (const [p, d] of sizes) if (d) Object.defineProperty(HTMLElement.prototype, p, d);
  vi.restoreAllMocks();
});

describe("ResourceList on All namespaces", () => {
  it("names each row's namespace on its second line on a phone", () => {
    const rows = renderList({ compact: true });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(/dev · Available · 1\/1/);
    expect(rows[1]).toHaveTextContent(/prod · Available · 3\/3/);
  });

  it("names it under the name beside the pane, where the Namespace column has no room", () => {
    const rows = renderList({ compact: false, besidePane: true });
    expect(screen.queryByRole("columnheader", { name: /Namespace/ })).toBeNull();
    expect(rows[0]).toHaveTextContent("dev");
    expect(rows[1]).toHaveTextContent("prod");
  });

  it("doesn't repeat it in one namespace", () => {
    const rows = renderList({ compact: true, showNamespace: false });
    expect(rows[0]).not.toHaveTextContent("dev");
  });
});
