// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { type DataColumn, DataList, type DataListGroups, fitColumns, trackMin, widenTracks } from "@/components/data-list/DataList";

interface Pod { name: string; status: string }

const cols = (...specs: [string, string, (1 | 2 | 3 | 4 | 5)?][]): DataColumn<Pod>[] =>
  specs.map(([id, width, priority]) => ({ id, header: id, width, priority, render: (r: Pod) => r.name }));

describe("trackMin", () => {
  it("reads a track's narrowest width", () => {
    expect(trackMin("minmax(14rem, 2.2fr)")).toBe(224);
    expect(trackMin("4.5rem")).toBe(72);
    expect(trackMin("120px")).toBe(120);
    expect(trackMin("minmax(0, 1fr)")).toBe(0);
    expect(trackMin("1fr")).toBe(1);
    expect(trackMin("6rem", 20)).toBe(120);
  });
});

describe("fitColumns", () => {
  // The pods list: name and status always, then ready and age, restarts and namespace, CPU and memory, node.
  const pods = cols(
    ["name", "minmax(14rem, 2.2fr)", 1], ["namespace", "minmax(7rem, 0.8fr)", 3], ["status", "minmax(7.5rem, 1fr)", 1],
    ["ready", "4rem", 2], ["restarts", "4.5rem", 3], ["cpu", "4.5rem", 4], ["memory", "5rem", 4],
    ["node", "minmax(6rem, 1fr)", 5], ["age", "4.5rem", 2],
  );
  const ids = (c: DataColumn<Pod>[]) => c.map((x) => x.id);

  it("keeps every column when they fit, or before the list is measured", () => {
    expect(ids(fitColumns(pods, 2000, 36))).toEqual(ids(pods));
    expect(ids(fitColumns(pods, 0, 36))).toEqual(ids(pods));
  });

  it("drops the lowest priority first, the rightmost of a priority before the others", () => {
    // 766 px: no CPU, memory or node; the rest fit without scrolling sideways.
    expect(ids(fitColumns(pods, 764, 36))).toEqual(["name", "namespace", "status", "ready", "restarts", "age"]);
    // A little wider than all but node: memory and CPU come back first.
    expect(ids(fitColumns(pods, 860, 36))).toEqual(["name", "namespace", "status", "ready", "restarts", "cpu", "memory", "age"]);
    expect(ids(fitColumns(pods, 800, 36))).toEqual(["name", "namespace", "status", "ready", "restarts", "cpu", "age"]);
  });

  it("never drops priority 1, even when it doesn't fit", () => {
    expect(ids(fitColumns(pods, 200, 36))).toEqual(["name", "status"]);
  });

  it("treats columns without a priority as always shown", () => {
    expect(ids(fitColumns(cols(["a", "20rem"], ["b", "20rem"]), 100))).toEqual(["a", "b"]);
  });

  // Shift-M sorts by memory at a width that has no room for it: memory shows, restarts makes way.
  it("keeps the column the list is sorted by, in place of the next ones to go", () => {
    expect(ids(fitColumns(pods, 764, 36, 16, "memory"))).toEqual(["name", "namespace", "status", "ready", "memory", "age"]);
    expect(ids(fitColumns(pods, 764, 36, 16, "node"))).toEqual(["name", "namespace", "status", "ready", "node", "age"]);
    expect(ids(fitColumns(pods, 764, 36, 16, "name"))).toEqual(["name", "namespace", "status", "ready", "restarts", "age"]);
  });
});

describe("widenTracks", () => {
  const c = cols(["name", "minmax(10rem, 1fr)"], ["restarts", "4.5rem"], ["age", "4rem"], ["node", "1fr"]);

  it("grows a narrow track to its header's words where the list has room", () => {
    // Restarts needs 90 px, age 70; 800 px leaves room for both.
    expect(widenTracks(c, { restarts: 89.2, age: 70 }, 800)).toEqual(["minmax(10rem, 1fr)", "90px", "70px", "1fr"]);
    // A flexible track's narrowest width grows the same way.
    expect(widenTracks(c, { name: 200 }, 800)).toEqual(["minmax(200px, 1fr)", "4.5rem", "4rem", "1fr"]);
  });

  it("grows the tracks short by the least first, as far as the room goes", () => {
    // 160 + 72 + 64 = 296 px of minimums; 310 px leaves 14: enough for age (6 short), not for restarts (18).
    expect(widenTracks(c, { restarts: 90, age: 70 }, 310)).toEqual(["minmax(10rem, 1fr)", "4.5rem", "70px", "1fr"]);
  });

  it("leaves the tracks alone before the list is measured, and tracks it can't read", () => {
    expect(widenTracks(c, { restarts: 90 }, 0)).toEqual(c.map((x) => x.width));
    expect(widenTracks(c, { node: 300 }, 800)[3]).toBe("1fr");
  });
});

describe("DataList headers cut short", () => {
  afterEach(() => vi.restoreAllMocks());

  it("have their words in a tooltip, and only those", () => {
    // The words need 100 px; the restarts header has 60, the name header 200.
    vi.spyOn(document, "createRange").mockImplementation(() => ({ selectNodeContents: () => undefined, getBoundingClientRect: () => ({ width: 100 }) }) as unknown as Range);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { width: this.dataset.header === "restarts" ? 60 : 200 } as DOMRect;
    });
    const columns: DataColumn<Pod>[] = [
      { id: "name", header: "Name", width: "minmax(10rem, 1fr)", sortable: true, render: (r) => r.name },
      { id: "restarts", header: "Restarts", width: "4.5rem", sortable: true, render: () => "0" },
    ];
    render(<MemoryRouter><DataList rows={[{ name: "web-1", status: "Running" }]} rowKey={(r) => r.name} columns={columns} label="Pods" onSort={() => undefined} /></MemoryRouter>);
    const restarts = screen.getAllByRole("columnheader")[1]!;
    // The one tooltip, drawn in the body, is the cut header's.
    expect(screen.getAllByRole("tooltip", { hidden: true }).map((tip) => tip.textContent)).toEqual(["Restarts"]);
    // Its button's name says it already; the tooltip isn't read again.
    expect(within(restarts).getByRole("button")).not.toHaveAttribute("aria-describedby");
  });
});

/** The line over rows sorted by a column the list doesn't show: its live region. */
const sortLine = () => screen.getByText(/^Sorted by /).closest("[aria-live]");

describe("DataList states", () => {
  afterEach(() => vi.restoreAllMocks());
  const rows: Pod[] = [{ name: "web-1", status: "Running" }];
  const columns = cols(["name", "minmax(10rem, 1fr)"]);
  const renderList = (props: Partial<Parameters<typeof DataList<Pod>>[0]>) =>
    render(<MemoryRouter><DataList<Pod> rows={[]} rowKey={(r) => r.name} columns={columns} label="Pods" what="Pods" empty={<p>No pods</p>} {...props} /></MemoryRouter>);

  it("shows skeleton rows in the list's grid while loading, not that it is empty", () => {
    renderList({ loading: true });
    const status = screen.getByRole("status", { name: "Loading" });
    expect(status.querySelectorAll(".kg-skeleton").length).toBeGreaterThan(0);
    expect(screen.queryByText("No pods")).toBeNull();
    expect(screen.getByRole("grid", { name: "Pods" })).toHaveAttribute("aria-busy", "true");
  });

  it("says it is empty only once loading is done without an error", () => {
    renderList({});
    expect(screen.getByText("No pods")).toBeInTheDocument();
  });

  it("shows the cause of a failure in place of the rows, in plain words", () => {
    renderList({ error: { error: new TypeError("Failed to fetch") } });
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load Pods");
    expect(screen.getByText("KubeGlass can't reach its server.")).toBeInTheDocument();
    expect(screen.queryByText("No pods")).toBeNull();
  });

  it("keeps the rows when a refresh fails", () => {
    renderList({ rows, error: { error: new TypeError("Failed to fetch") } });
    expect(screen.getByText("web-1")).toBeInTheDocument();
    expect(screen.getByText("Couldn't refresh Pods:")).toBeInTheDocument();
  });

  it("reports the columns it had no room for", () => {
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
    const onHidden = vi.fn();
    render(
      <MemoryRouter>
        <DataList<Pod> rows={rows} rowKey={(r) => r.name} columns={cols(["name", "12rem", 1], ["node", "8rem", 5], ["ip", "6rem", 4])} label="Pods" onHiddenColumns={onHidden} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("columnheader", { name: "node" })).toBeNull();
    expect(screen.getByRole("columnheader", { name: "ip" })).toBeInTheDocument();
    expect(onHidden).toHaveBeenLastCalledWith(["node"]);
    width.mockRestore();
  });

  it("shows the column it is sorted by, sorted, when the width would leave it out", () => {
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
    const onHidden = vi.fn();
    render(
      <MemoryRouter>
        <DataList<Pod> rows={rows} rowKey={(r) => r.name} columns={cols(["name", "12rem", 1], ["node", "8rem", 5], ["ip", "6rem", 4])} label="Pods" sort={{ column: "node", dir: "desc" }} onHiddenColumns={onHidden} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("columnheader", { name: "node" })).toHaveAttribute("aria-sort", "descending");
    expect(screen.queryByRole("columnheader", { name: "ip" })).toBeNull();
    expect(onHidden).toHaveBeenLastCalledWith(["ip"]);
    expect(screen.queryByText(/Sorted by/)).toBeNull();
    width.mockRestore();
  });

  // A phone's list, or one beside the pane, has its few columns; one the user turned off isn't given.
  it("says what it is sorted by when it doesn't show that column, and goes back to its own order", () => {
    const onClear = vi.fn();
    const { rerender } = render(
      <MemoryRouter>
        <DataList<Pod> rows={rows} rowKey={(r) => r.name} columns={cols(["name", "1fr"])} label="Pods" sort={{ column: "memory", dir: "desc" }} sortLabel="Memory" onClearSort={onClear} compact />
      </MemoryRouter>,
    );
    expect(sortLine()).toHaveTextContent("Sorted by Memory, descending");
    fireEvent.click(screen.getByRole("button", { name: "Clear sort" }));
    expect(onClear).toHaveBeenCalledOnce();

    // Its own order on a column it doesn't show: said, with nothing to clear.
    rerender(
      <MemoryRouter>
        <DataList<Pod> rows={rows} rowKey={(r) => r.name} columns={cols(["name", "1fr"])} label="Pods" sort={{ column: "value", dir: "asc" }} sortLabel="Value" compact />
      </MemoryRouter>,
    );
    expect(sortLine()).toHaveTextContent("Sorted by Value, ascending");
    expect(screen.queryByRole("button", { name: "Clear sort" })).toBeNull();
  });

  // The button goes as the line empties: the focus went to the page's body.
  it("puts the focus on the list's Tab stop after Clear sort", async () => {
    function Sorting() {
      const [sort, setSort] = useState<{ column: string; dir: "asc" | "desc" }>({ column: "memory", dir: "desc" });
      return (
        <MemoryRouter>
          <DataList<Pod> rows={rows} rowKey={(r) => r.name} columns={cols(["name", "1fr"])} label="Pods" sort={sort} sortLabel={sort.column === "name" ? "Name" : "Memory"} onClearSort={() => setSort({ column: "name", dir: "asc" })} compact />
        </MemoryRouter>
      );
    }
    render(<Sorting />);
    const clear = screen.getByRole("button", { name: "Clear sort" });
    act(() => clear.focus());
    fireEvent.click(clear);
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(undefined))); });
    expect(screen.queryByRole("button", { name: "Clear sort" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByText("web-1").closest("[role=row]"));
  });

  // A live region that comes into the page with its words isn't read by many screen readers, and one with a button in it reads the button.
  it("says it in a live region that is in the page before, without Clear sort in it", () => {
    const list = (sort: { column: string; dir: "asc" | "desc" }) => (
      <MemoryRouter>
        <DataList<Pod> rows={rows} rowKey={(r) => r.name} columns={cols(["name", "1fr"])} label="Pods" sort={sort} sortLabel={sort.column === "name" ? "Name" : "Memory"} onClearSort={() => undefined} compact />
      </MemoryRouter>
    );
    const { container, rerender } = render(list({ column: "name", dir: "asc" }));
    const live = container.querySelector("[aria-live=polite]");
    expect(live).toBeInTheDocument();
    expect(live?.textContent).toBe("");
    rerender(list({ column: "memory", dir: "desc" }));
    expect(container.querySelector("[aria-live=polite]")).toBe(live);
    expect(live).toHaveTextContent(/^Sorted by Memory, descending$/);
    expect(live).not.toContainElement(screen.getByRole("button", { name: "Clear sort" }));
  });
});

interface Item { id: string; group: string }

const columns: DataColumn<Item>[] = [{ id: "name", header: "Name", width: "1fr", render: (r) => r.id }];
const groups: DataListGroups<Item> = { key: (r) => r.group, heading: (key, rows) => `${key}: ${rows}` };

function renderList(rows: Item[]) {
  return render(<MemoryRouter><DataList rows={rows} rowKey={(r) => r.id} columns={columns} label="Things" groups={groups} /></MemoryRouter>);
}

describe("DataList groups", () => {
  // jsdom lays nothing out; give elements a size so the virtual list draws rows.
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

  it("puts a heading before each group's first row, and keeps each row's index in rows", () => {
    renderList([{ id: "a", group: "lab" }, { id: "b", group: "lab" }, { id: "c", group: "eu" }]);
    const table = screen.getByRole("grid", { name: "Things" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => r.textContent)).toEqual(["lab: 2", "a", "b", "eu: 1", "c"]);
    expect(within(rows[0]!).getByRole("rowheader")).toHaveTextContent("lab: 2");
    // Handlers read a row's place in rows; screen readers its place among all rows.
    expect(rows[4]).toHaveAttribute("data-index", "2");
    expect(rows[4]).toHaveAttribute("aria-rowindex", "6");
    expect(table).toHaveAttribute("aria-rowcount", "6");
  });

  it("does the same in a long list, which draws only the rows on screen", () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ id: `r${i}`, group: i < 100 ? "lab" : "eu" }));
    renderList(rows);
    const first = within(screen.getByRole("grid")).getAllByRole("row")[1]!;
    expect(first).toHaveTextContent("lab: 100");
    expect(first.getAttribute("data-item")).toBe("0");
    expect(screen.getByText("r0").closest("[role=row]")).toHaveAttribute("data-index", "0");
    expect(screen.getByText("r0").closest("[role=row]")).toHaveAttribute("data-item", "1");
  });

  it("has no headings without groups", () => {
    render(<MemoryRouter><DataList rows={[{ id: "a", group: "lab" }]} rowKey={(r) => r.id} columns={columns} label="Things" /></MemoryRouter>);
    expect(screen.queryByRole("rowheader")).toBeNull();
    expect(screen.getAllByRole("row")[1]).toHaveAttribute("aria-rowindex", "2");
  });
});
