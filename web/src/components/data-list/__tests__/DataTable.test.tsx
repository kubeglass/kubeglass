// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, Route, Routes, useParams } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DataTable, humanStatus, type TableColumn } from "@/components/data-list/DataTable";
import { ApiError } from "@/lib/api";

interface Release { name: string; ns: string; revision: number; status: string }

const releases: Release[] = [
  { name: "web", ns: "shop", revision: 3, status: "deployed" },
  { name: "api", ns: "shop", revision: 12, status: "failed" },
  { name: "db", ns: "data", revision: 1, status: "deployed" },
];

const columns: TableColumn<Release>[] = [
  { key: "name", label: "Name", render: (r) => <span>{r.name}</span> },
  { key: "ns", label: "Namespace", render: (r) => r.ns },
  { key: "revision", label: "Revision", render: (r) => r.revision, sortValue: (r) => r.revision, align: "right" },
  { key: "status", label: "Status", render: (r) => r.status, defaultVisible: false },
];

function Release() {
  const { name } = useParams();
  return <p>release {name}</p>;
}

function renderTable(props: Partial<Parameters<typeof DataTable<Release>>[0]> = {}) {
  return render(
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route path="/" element={<DataTable<Release> columns={columns} data={releases} rowKey={(r) => `${r.ns}/${r.name}`} {...props} />} />
        <Route path="/releases/:name" element={<Release />} />
      </Routes>
    </MemoryRouter>,
  );
}

const names = () => screen.getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("gridcell").find((c) => c.textContent)?.textContent);

describe("DataTable", () => {
  beforeEach(() => localStorage.clear());

  it("sorts by the first column, and by a header when it is clicked", () => {
    renderTable();
    expect(names()).toEqual(["api", "db", "web"]);
    fireEvent.click(screen.getByRole("button", { name: "Revision" }));
    expect(names()).toEqual(["db", "web", "api"]);
    expect(screen.getByRole("columnheader", { name: /Revision/ })).toHaveAttribute("aria-sort", "ascending");
    fireEvent.click(screen.getByRole("button", { name: "Revision" }));
    expect(names()).toEqual(["api", "web", "db"]);
  });

  it("keeps the order of the data with an empty default sort, and saves a sort per table", () => {
    const { unmount } = renderTable({ defaultSort: { column: "" }, tableId: "t1" });
    expect(names()).toEqual(["web", "api", "db"]);
    fireEvent.click(screen.getByRole("button", { name: "Name" }));
    unmount();
    renderTable({ defaultSort: { column: "" }, tableId: "t1" });
    expect(names()).toEqual(["api", "db", "web"]);
  });

  it("filters on every term, and says when nothing matches", () => {
    renderTable();
    const filter = screen.getByRole("searchbox");
    fireEvent.change(filter, { target: { value: "shop 12" } });
    expect(names()).toEqual(["api"]);
    expect(screen.getByText("1 of 3")).toBeInTheDocument();
    fireEvent.change(filter, { target: { value: "nothing" } });
    expect(screen.getByText(/Nothing matches/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(names()).toHaveLength(3);
  });

  it("hides columns that start hidden, and shows them from the column picker", () => {
    renderTable();
    expect(screen.queryByRole("columnheader", { name: "Status" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Columns" })).getByLabelText("Status"));
    expect(screen.getByRole("columnheader", { name: "Status" })).toBeInTheDocument();
  });

  it("makes rows links that open from the keyboard", () => {
    renderTable({ rowHref: (r) => `/releases/${r.name}` });
    const row = screen.getAllByRole("row")[1]!;
    expect(row.querySelector("[data-row-link]")).toHaveAttribute("href", "/releases/api");
    fireEvent.keyDown(document.body, { key: "j" });
    expect(screen.getAllByRole("row")[1]).toHaveAttribute("data-focused");
    fireEvent.keyDown(document.body, { key: "j" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(screen.getByText("release db")).toBeInTheDocument();
  });

  // DataList runs onOpen on a plain click of a row that is a link; Enter followed the link instead.
  it("opens a row the same way from a click and from Enter when its rows are links with onRowClick too", () => {
    const onRowClick = vi.fn();
    renderTable({ rowHref: (r) => `/releases/${r.name}`, onRowClick });
    fireEvent.click(screen.getAllByRole("row")[1]!.querySelector("a[data-row-link-under]")!);
    expect(onRowClick).toHaveBeenLastCalledWith(expect.objectContaining({ name: "api" }));
    fireEvent.keyDown(document.body, { key: "j" });
    fireEvent.keyDown(document.body, { key: "j" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(onRowClick).toHaveBeenLastCalledWith(expect.objectContaining({ name: "db" }));
    expect(screen.queryByText("release db")).toBeNull();
  });

  it("hands its own keys the focused row, and lists them in the footer", () => {
    const seen: string[] = [];
    renderTable({
      extraKeys: (e, row) => {
        if (e.key !== "x" || !row) return false;
        seen.push(row.name);
        return true;
      },
      keyHints: ["x release notes"],
    });
    fireEvent.keyDown(document.body, { key: "x" });
    expect(seen).toEqual([]);
    fireEvent.keyDown(document.body, { key: "j" });
    fireEvent.keyDown(document.body, { key: "x" });
    expect(seen).toEqual(["api"]);
    expect(screen.getByText(/x release notes/)).toBeInTheDocument();
  });

  it("opens and closes a row's panel with a click and the arrow keys", () => {
    renderTable({ renderExpandedRow: (r) => <p>history of {r.name}</p> });
    const toggle = within(screen.getAllByRole("row")[1]!).getByRole("button", { name: "Expand row" });
    fireEvent.click(toggle);
    expect(screen.getByText("history of api")).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "j" });
    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    expect(screen.queryByText("history of api")).toBeNull();
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(screen.getByText("history of api")).toBeInTheDocument();
  });

  it("selects rows, with shift for a range, and runs bulk actions on them", () => {
    const onClick = vi.fn();
    function Selecting() {
      const [selected, setSelected] = useState<Set<string>>(new Set());
      return <DataTable<Release> columns={columns} data={releases} rowKey={(r) => `${r.ns}/${r.name}`} selectable selected={selected} onSelectedChange={setSelected} bulkActions={[{ label: "Uninstall", onClick }]} />;
    }
    render(<MemoryRouter><Selecting /></MemoryRouter>);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select shop/api" }));
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select shop/web" }), { shiftKey: true });
    expect(screen.getByText("3 selected")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Uninstall" }));
    expect(onClick).toHaveBeenCalledWith(new Set(["shop/api", "data/db", "shop/web"]));
  });

  it("marks rows that need attention and counts statuses in the footer", () => {
    renderTable({ rowTone: (r) => (r.status === "failed" ? "error" : undefined), statusAccessor: (r) => r.status });
    expect(screen.getAllByRole("row")[1]).toHaveClass("kg-list-row-attention");
    expect(screen.getByText("Deployed: 2")).toBeInTheDocument();
    expect(screen.getByText("Failed: 1")).toBeInTheDocument();
  });

  it("names statuses in the footer with the caller's labels", () => {
    renderTable({ statusAccessor: (r) => r.status, statusLabel: (s) => (s === "deployed" ? "Installed" : s) });
    expect(screen.getByText("Installed: 2")).toBeInTheDocument();
  });

  it("shows skeleton rows and no count while the first rows load", () => {
    renderTable({ data: [], isLoading: true, emptyMessage: "No releases" });
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
    expect(screen.queryByText("No releases")).toBeNull();
    expect(screen.queryByText(/items?$/)).toBeNull();
  });

  it("says why the rows couldn't load, with Try again, and gives no count", () => {
    const onRetry = vi.fn();
    renderTable({ data: [], label: "Releases", error: new ApiError(503, "Service Unavailable", undefined), onRetry, emptyMessage: "No releases" });
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load Releases");
    expect(screen.getByText("The proxy or load balancer in front of KubeGlass says it can't handle the request right now.")).toBeInTheDocument();
    expect(screen.queryByText(/API Error 503/)).toBeNull();
    expect(screen.queryByText("No releases")).toBeNull();
    expect(screen.queryByText("0 items")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalled();
    expect(screen.getByRole("link", { name: /Cluster status/ })).toBeInTheDocument();
  });

  it("keeps the last rows under a note when a refresh fails", () => {
    const at = new Date(2026, 9, 6, 12, 4).getTime();
    renderTable({ label: "Releases", error: new ApiError(502, "Bad Gateway", undefined), updatedAt: at });
    expect(names()).toEqual(["api", "db", "web"]);
    expect(screen.getByText("Couldn't refresh Releases:")).toBeInTheDocument();
    expect(screen.getByText(/^Data from 12:04/)).toBeInTheDocument();
    expect(screen.getByText("3 items")).toBeInTheDocument();
  });

  // Without a byte order mark Excel reads the file in the system's code
  // page: translated headers and names outside ASCII came out garbled.
  it("exports what it shows as CSV that Excel reads as UTF-8", async () => {
    const created: Blob[] = [];
    const url = vi.spyOn(URL, "createObjectURL").mockImplementation((b) => { created.push(b as Blob); return "blob:x"; });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    renderTable({ exportName: "releases" });
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "As CSV" }));
    expect(created).toHaveLength(1);
    expect(created[0]!.type).toBe("text/csv;charset=utf-8");
    // blob.text() would drop the mark: UTF-8 decoding strips it.
    const bytes = new Uint8Array(await created[0]!.arrayBuffer());
    expect([...bytes.slice(0, 4)]).toEqual([0xef, 0xbb, 0xbf, 0x22]);
    url.mockRestore();
  });

  it("says why it is empty", () => {
    renderTable({ data: [], emptyMessage: "No releases" });
    expect(screen.getByText("No releases")).toBeInTheDocument();
  });

  // A page whose server filters by the text too keeps it: no rows under it
  // means nothing matched, and Clear filter goes to the page.
  it("takes its filter from the page, and says when nothing the server sent matches it", () => {
    const onFilterChange = vi.fn();
    const { rerender } = renderTable({ filter: "shop", onFilterChange });
    expect(screen.getByRole("searchbox")).toHaveValue("shop");
    expect(names()).toEqual(["api", "web"]);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "shop 12" } });
    expect(onFilterChange).toHaveBeenLastCalledWith("shop 12");
    rerender(
      <MemoryRouter initialEntries={["/"]}>
        <DataTable<Release> columns={columns} data={[]} rowKey={(r) => r.name} emptyMessage="No releases" filter="nothing" onFilterChange={onFilterChange} />
      </MemoryRouter>,
    );
    expect(screen.getByText("Nothing matches “nothing”")).toBeInTheDocument();
    expect(screen.queryByText("No releases")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(onFilterChange).toHaveBeenLastCalledWith("");
  });
});

describe("humanStatus", () => {
  it("reads a status key as words", () => {
    expect(humanStatus("expiring-soon")).toBe("Expiring soon");
    expect(humanStatus("parse_error")).toBe("Parse error");
    expect(humanStatus("deployed")).toBe("Deployed");
  });
});

describe("DataTable with many rows", () => {
  // jsdom lays nothing out; give elements a size so the virtual list renders rows.
  const sizes = { offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"), offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth") };
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 800 });
    // The virtualizer reads the scroller's client height.
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 1200 });
  });
  afterAll(() => {
    if (sizes.offsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", sizes.offsetHeight);
    Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
    if (sizes.offsetWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", sizes.offsetWidth);
  });

  it("renders only the rows on screen", () => {
    const many = Array.from({ length: 2000 }, (_, i) => ({ name: `r-${String(i).padStart(4, "0")}`, ns: "x", revision: i, status: "deployed" }));
    renderTable({ data: many });
    const shown = screen.getAllByRole("row").length - 1;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(200);
    expect(screen.getByText("2,000 items")).toBeInTheDocument();
  });
});
