// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A table sorted by a column it doesn't show (a phone shows few; Columns
 * can turn one off) says what its rows are sorted by, and Clear sort goes
 * back to its own order, for good.
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { appStorage } from "@/lib/app-storage";

const screenSize = vi.hoisted(() => ({ phone: false }));
vi.mock("@/hooks/ui/useIsMobile", () => ({ useIsMobile: () => screenSize.phone }));

interface Release { name: string; revision: number; status: string }

const releases: Release[] = [
  { name: "web", revision: 3, status: "deployed" },
  { name: "api", revision: 12, status: "failed" },
  { name: "db", revision: 1, status: "pending" },
];

const columns: TableColumn<Release>[] = [
  { key: "name", label: "Name", render: (r) => r.name },
  { key: "revision", label: "Revision", render: (r) => r.revision, sortValue: (r) => r.revision, numeric: true },
  { key: "status", label: "Status", render: (r) => r.status, defaultVisible: false },
];

const renderTable = () => render(<MemoryRouter><DataTable<Release> columns={columns} data={releases} rowKey={(r) => r.name} label="Releases" tableId="releases" /></MemoryRouter>);
const names = () => within(screen.getByRole("grid")).getAllByRole("row").slice(1).map((r) => r.textContent);

beforeEach(() => {
  screenSize.phone = false;
  appStorage.removeItem("kg-sort-releases");
});

describe("DataTable sorted by a column it doesn't show", () => {
  it("says so on a phone, and Clear sort goes back to its own order", () => {
    screenSize.phone = true;
    appStorage.setItem("kg-sort-releases", JSON.stringify({ col: "revision", dir: "desc" }));
    renderTable();
    expect(names()).toEqual(["api", "web", "db"]);
    expect(screen.getByText(/^Sorted by /)).toHaveTextContent("Sorted by Revision, descending");
    fireEvent.click(screen.getByRole("button", { name: "Clear sort" }));
    expect(names()).toEqual(["api", "db", "web"]);
    expect(screen.queryByText(/Sorted by/)).toBeNull();
    expect(appStorage.getItem("kg-sort-releases")).toBe(JSON.stringify({ col: "name", dir: "asc" }));
  });

  it("names a column turned off", () => {
    appStorage.setItem("kg-sort-releases", JSON.stringify({ col: "status", dir: "asc" }));
    renderTable();
    expect(screen.getByText(/^Sorted by /)).toHaveTextContent("Sorted by Status, ascending");
  });

  it("says nothing in its own order", () => {
    screenSize.phone = true;
    renderTable();
    expect(screen.queryByText(/Sorted by/)).toBeNull();
  });
});
