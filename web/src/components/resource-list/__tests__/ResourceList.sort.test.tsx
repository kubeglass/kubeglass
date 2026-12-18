// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A list sorted by a column it doesn't show, as Shift-M sorts Pods by
 * memory on a phone or beside the pane, ordered its rows with no sign of
 * why. It says what they are sorted by, and Clear sort goes back to the
 * kind's own order.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { BUILTIN_EXTRAS } from "@/kinds/columns";
import { buildRegistry } from "@/kinds/registry";
import type { Column, Row } from "@/kinds/types";

import type { SortState } from "../listState";
import { ResourceList } from "../ResourceList";

const kind = buildRegistry(undefined, BUILTIN_EXTRAS).resolve("pods")!;
const pod = (name: string): Row => ({ obj: { apiVersion: "v1", kind: "Pod", metadata: { name, namespace: "shop", uid: name, creationTimestamp: new Date().toISOString() } } });

function renderList({ sort, compact, columns = kind.columns ?? [], sortLabel, onClearSort }: { sort: SortState; compact: boolean; columns?: Column[]; sortLabel?: string; onClearSort?: () => void }) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ResourceList
          kind={kind}
          rows={[pod("web-1"), pod("web-2")]}
          columns={columns}
          showNamespace={false}
          showStatus
          sort={sort}
          onSort={() => {}}
          sortLabel={sortLabel}
          onClearSort={onClearSort}
          selected={new Set()}
          onToggle={() => {}}
          onToggleAll={() => {}}
          focusedKey={undefined}
          onFocus={() => {}}
          actions={{ can: { logs: false, shell: false, restart: false, delete: false }, kindActions: [], canShell: () => false, may: () => false } as never}
          compact={compact}
          rowMenu={() => []}
          onContextMenu={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("ResourceList sorted by a column it doesn't show", () => {
  it("says so on a phone, with Clear sort", () => {
    const onClearSort = vi.fn();
    renderList({ sort: { column: "memory", dir: "desc" }, compact: true, onClearSort });
    expect(screen.getByText(/^Sorted by /)).toHaveTextContent("Sorted by Memory, descending");
    fireEvent.click(screen.getByRole("button", { name: "Clear sort" }));
    expect(onClearSort).toHaveBeenCalledOnce();
  });

  it("doesn't on a phone sorted by status, which shows with the name", () => {
    renderList({ sort: { column: "status", dir: "desc" }, compact: true });
    expect(screen.queryByText(/Sorted by/)).toBeNull();
  });

  it("names a column the user turned off", () => {
    renderList({ sort: { column: "node", dir: "asc" }, compact: false, columns: (kind.columns ?? []).filter((c) => c.id !== "node"), sortLabel: "Node" });
    expect(screen.getByText(/^Sorted by /)).toHaveTextContent("Sorted by Node, ascending");
  });

  it("doesn't when the list shows the column", () => {
    renderList({ sort: { column: "restarts", dir: "desc" }, compact: false });
    expect(screen.getByRole("columnheader", { name: "Restarts" })).toHaveAttribute("aria-sort", "descending");
    expect(screen.queryByText(/Sorted by/)).toBeNull();
  });
});
