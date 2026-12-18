// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The list as a grid: one Tab stop, the arrows, the row actions' column, cut text. */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { Link, MemoryRouter } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DataList } from "@/components/data-list/DataList";
import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { ObjectLink } from "@/kinds/columns/helpers";

interface Pod { name: string; ns: string; node: string; restarts: number }

const pods: Pod[] = Array.from({ length: 5 }, (_, i) => ({ name: `web-${i}`, ns: i % 2 ? "shop" : "data", node: `node-${i}`, restarts: i * 3 }));

const columns: TableColumn<Pod>[] = [
  { key: "name", label: "Name", render: (r) => <Link to={`/pods/${r.name}`}>{r.name}</Link>, sortValue: (r) => r.name },
  { key: "ns", label: "Namespace", render: (r) => <Link to={`/ns/${r.ns}`}>{r.ns}</Link>, sortValue: (r) => r.ns },
  { key: "node", label: "Node", render: (r) => <span className="truncate">{r.node}</span>, sortValue: (r) => r.node },
  { key: "restarts", label: "Restarts", render: (r) => r.restarts, sortValue: (r) => r.restarts, numeric: true },
];

const onLogs = vi.fn();
function renderTable(extra: Partial<Parameters<typeof DataTable<Pod>>[0]> = {}) {
  return render(
    <MemoryRouter>
      <button>before</button>
      <DataTable<Pod>
        columns={columns}
        data={pods}
        rowKey={(r) => r.name}
        label="Pods"
        selectable
        selected={new Set()}
        onSelectedChange={() => undefined}
        onRowClick={() => undefined}
        rowActions={(r) => <button type="button" className="kg-list-action kg-list-action-icon" aria-label={`Logs of ${r.name}`} onClick={() => onLogs(r.name)}>L</button>}
        {...extra}
      />
      <button>after</button>
    </MemoryRouter>,
  );
}

const grid = () => screen.getByRole("grid", { name: "Pods" });
const dataRows = () => within(grid()).getAllByRole("row").slice(1);
const press = (key: string, init: KeyboardEventInit = {}) => {
  const target = document.activeElement ?? document.body;
  fireEvent.keyDown(target, { key, ...init });
};
/** Focus as the browser gives it, with React's work for it done. */
const focus = (el: HTMLElement) => act(() => el.focus());
const nextFrame = () => act(async () => { await new Promise((r) => requestAnimationFrame(() => r(undefined))); });

// jsdom lays nothing out; the arrows only go to controls with boxes.
const rects = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "getClientRects");
beforeAll(() => { HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList; });
afterAll(() => { if (rects) Object.defineProperty(HTMLElement.prototype, "getClientRects", rects); });
beforeEach(() => { localStorage.clear(); onLogs.mockReset(); });

describe("DataList as a grid", () => {
  // Each pod row was seven Tab stops: 322 presses to pass 46 pods.
  it("is one Tab stop: the first row, with every control in the rows and the header out of the Tab order", () => {
    renderTable();
    const stops = [...grid().querySelectorAll<HTMLElement>("a[href], button, input, [tabindex]")].filter((el) => el.tabIndex >= 0);
    expect(stops).toEqual([dataRows()[0]]);
    expect(within(grid()).getByRole("button", { name: "Restarts" })).toHaveAttribute("tabindex", "-1");
    expect(within(dataRows()[0]!).getByRole("link", { name: "web-0" })).toHaveAttribute("tabindex", "-1");
    expect(within(dataRows()[0]!).getByRole("checkbox")).toHaveAttribute("tabindex", "-1");
  });

  it("moves the Tab stop, and the focus, with the cursor", async () => {
    renderTable();
    focus(dataRows()[0]!);
    press("j");
    await nextFrame();
    expect(dataRows()[1]).toHaveFocus();
    expect(dataRows()[1]).toHaveAttribute("tabindex", "0");
    expect(dataRows()[0]).toHaveAttribute("tabindex", "-1");
    press("ArrowDown");
    press("ArrowDown");
    await nextFrame();
    expect(dataRows()[3]).toHaveFocus();
    press("Home");
    await nextFrame();
    expect(dataRows()[0]).toHaveFocus();
    press("PageDown");
    await nextFrame();
    expect(document.activeElement).toBe(dataRows()[4]);
  });

  it("goes left and right through a row's controls, and back to the row", () => {
    renderTable();
    const row = dataRows()[2]!;
    focus(row);
    press("ArrowRight");
    expect(within(row).getByRole("checkbox")).toHaveFocus();
    press("ArrowRight");
    expect(within(row).getByRole("link", { name: "web-2" })).toHaveFocus();
    press("ArrowRight");
    expect(within(row).getByRole("link", { name: "data" })).toHaveFocus();
    press("ArrowRight");
    expect(within(row).getByRole("button", { name: "Logs of web-2" })).toHaveFocus();
    press("ArrowRight");
    expect(within(row).getByRole("button", { name: "Logs of web-2" })).toHaveFocus();
    press("ArrowLeft");
    press("ArrowLeft");
    press("ArrowLeft");
    press("ArrowLeft");
    expect(row).toHaveFocus();
  });

  it("goes up from the first row to the header, along it, and down again", () => {
    renderTable();
    focus(dataRows()[0]!);
    press("ArrowUp");
    expect(within(grid()).getByRole("checkbox", { name: "Select all" })).toHaveFocus();
    press("ArrowRight");
    expect(within(grid()).getByRole("button", { name: "Name" })).toHaveFocus();
    press("ArrowDown");
    expect(dataRows()[0]).toHaveFocus();
  });

  it("opens the row's buttons with Shift+F10", () => {
    renderTable();
    const row = dataRows()[1]!;
    focus(row);
    press("F10", { shiftKey: true });
    expect(within(row).getByRole("button", { name: "Logs of web-1" })).toHaveFocus();
  });

  it("gives the row actions a column of their own, after the values", () => {
    renderTable();
    const headers = within(grid()).getAllByRole("columnheader");
    expect(headers.at(-1)).toHaveTextContent("Actions");
    const cells = within(dataRows()[0]!).getAllByRole("gridcell");
    expect(cells.at(-1)).toContainElement(screen.getByRole("button", { name: "Logs of web-0" }));
    expect(cells.at(-1)).toHaveClass("kg-list-actions");
    // Its track is in the template, after the columns'.
    expect(dataRows()[0]!.style.gridTemplateColumns.trim().split(/\s+(?![^(]*\))/).at(-1)).toBe("2.5rem");
  });

  it("right-aligns numbers in figures of one width", () => {
    renderTable();
    expect(within(dataRows()[1]!).getByText("3")).toHaveClass("kg-num");
    expect(within(grid()).getByRole("columnheader", { name: "Restarts" }).className).toContain("justify-end");
  });

  // After /name and Enter the cursor stayed on a row the filter hid, so l, s and y did nothing.
  it("moves the cursor to the first match when the filter hides its row, and focuses it", async () => {
    renderTable();
    focus(dataRows()[1]!);
    press("j");
    await nextFrame();
    expect(dataRows()[2]).toHaveAttribute("data-focused");
    const filter = screen.getByRole("searchbox");
    fireEvent.change(filter, { target: { value: "web-4" } });
    focus(filter);
    fireEvent.keyDown(filter, { key: "Enter" });
    await nextFrame();
    await nextFrame();
    await nextFrame();
    expect(dataRows()).toHaveLength(1);
    expect(dataRows()[0]).toHaveAttribute("data-focused");
    expect(dataRows()[0]).toHaveFocus();
  });
});

describe("a list's filter", () => {
  // The list scrolls to the cursor's row when the cursor moves; Enter leaves it on a row the filter left, which may be off screen.
  it("shows the cursor's row when Enter goes back to the rows and the filter left it", async () => {
    const shown = vi.spyOn(Element.prototype, "scrollIntoView");
    renderTable();
    focus(dataRows()[1]!);
    press("j");
    press("j");
    await nextFrame();
    expect(dataRows()[3]).toHaveAttribute("data-focused");
    const filter = screen.getByRole("searchbox");
    fireEvent.change(filter, { target: { value: "web-3" } });
    focus(filter);
    shown.mockClear();
    fireEvent.keyDown(filter, { key: "Enter" });
    await nextFrame();
    await nextFrame();
    await nextFrame();
    expect(dataRows()).toHaveLength(1);
    expect(dataRows()[0]).toHaveFocus();
    expect(shown.mock.contexts).toContain(dataRows()[0]);
    shown.mockRestore();
  });
});

describe("a list whose rows open a panel", () => {
  // aria-expanded is a treegrid row's, not a grid row's (axe aria-conditional-attr).
  it("is a treegrid, its rows saying whether they are open", () => {
    renderTable({ renderExpandedRow: (r) => <p>details of {r.name}</p> });
    const tree = screen.getByRole("treegrid", { name: "Pods" });
    const row = within(tree).getAllByRole("row")[1]!;
    expect(row).toHaveAttribute("aria-expanded", "false");
    focus(row);
    press("ArrowRight");
    expect(within(tree).getAllByRole("row")[1]).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("details of web-0")).toBeInTheDocument();
  });

  it("leaves the open panel's controls in the Tab order, after its row", () => {
    renderTable({ renderExpandedRow: (r) => <button>Show all of {r.name}</button> });
    const row = within(screen.getByRole("treegrid")).getAllByRole("row")[1]!;
    focus(row);
    press("ArrowRight");
    const inPanel = screen.getByRole("button", { name: "Show all of web-0" });
    expect(inPanel.tabIndex).toBe(0);
    // The arrows go through the row's own controls, not the panel's.
    for (let i = 0; i < 8; i++) press("ArrowRight");
    expect(document.activeElement).not.toBe(inPanel);
  });
});

describe("the Columns picker", () => {
  // It opened without the focus, and Esc left the focus where it was, so the keyboard had to find it.
  it("takes the focus as it opens, and Esc gives it back to its button", () => {
    renderTable();
    const button = screen.getByRole("button", { name: "Columns" });
    focus(button);
    fireEvent.click(button);
    expect(within(screen.getByRole("dialog", { name: "Columns" })).getAllByRole("checkbox")[0]).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Columns" })).toBeNull();
    expect(button).toHaveFocus();
  });
});

describe("DataList cut text", () => {
  it("puts a cut cell's whole text on the link under the pointer, as its title", () => {
    function List() {
      const [focused, setFocused] = useState<string>();
      return (
        <DataList<Pod>
          rows={pods.slice(0, 1)}
          rowKey={(r) => r.name}
          columns={[
            { id: "name", header: "Name", width: "10rem", render: (r) => r.name },
            { id: "node", header: "Node", width: "4rem", render: (r) => <span className="truncate">{`${r.node}.us-east-1b.compute.internal`}</span> },
          ]}
          label="Pods"
          rowHref={(r) => `/pods/${r.name}`}
          focusedKey={focused}
          onFocus={setFocused}
        />
      );
    }
    render(<MemoryRouter><List /></MemoryRouter>);
    const row = screen.getAllByRole("row")[1]!;
    const [nameCell, nodeCell] = within(row).getAllByRole("gridcell");
    const cut = nodeCell!.querySelector<HTMLElement>(".truncate")!;
    // The node's text is wider than its cell; the name's isn't.
    Object.defineProperty(cut, "scrollWidth", { value: 200 });
    Object.defineProperty(cut, "clientWidth", { value: 60 });
    nameCell!.getBoundingClientRect = () => ({ left: 0, right: 160, top: 0, bottom: 36 }) as DOMRect;
    nodeCell!.getBoundingClientRect = () => ({ left: 160, right: 224, top: 0, bottom: 36 }) as DOMRect;
    cut.getBoundingClientRect = () => ({ left: 168, right: 220, top: 8, bottom: 28 }) as DOMRect;
    const link = row.querySelector<HTMLElement>(".kg-list-row-link")!;
    fireEvent.mouseMove(link, { clientX: 190, clientY: 18 });
    expect(link).toHaveAttribute("title", "node-0.us-east-1b.compute.internal");
    fireEvent.mouseMove(link, { clientX: 40, clientY: 18 });
    expect(link).not.toHaveAttribute("title");
  });

  // A link to another object (a pod's node, its owner) sits above the row's
  // link, so the pointer over it is on it, and only it can carry the title.
  it("puts a cut link's whole text on that link when the pointer is over it", () => {
    render(
      <MemoryRouter>
        <DataList<Pod>
          rows={pods.slice(0, 1)}
          rowKey={(r) => r.name}
          columns={[
            { id: "name", header: "Name", width: "10rem", render: (r) => r.name },
            { id: "node", header: "Node", width: "4rem", render: () => <ObjectLink kind="Node" apiVersion="v1" name="ip-10-0-12-34.ec2.internal" /> },
          ]}
          label="Pods"
          rowHref={(r) => `/pods/${r.name}`}
        />
      </MemoryRouter>,
    );
    const node = screen.getByRole("link", { name: "ip-10-0-12-34.ec2.internal" });
    Object.defineProperty(node, "scrollWidth", { value: 200 });
    Object.defineProperty(node, "clientWidth", { value: 60 });
    fireEvent.mouseMove(node, { clientX: 190, clientY: 18 });
    expect(node).toHaveAttribute("title", "ip-10-0-12-34.ec2.internal");
  });
});

describe("DataList with many rows", () => {
  // jsdom lays nothing out; give elements a size so the virtual list draws rows.
  const sizes = { offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight") };
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 800 });
    // The virtualizer reads the scroller's client height.
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
  });
  afterAll(() => {
    if (sizes.offsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", sizes.offsetHeight);
    Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  });

  // The focused row could scroll out of the page and take the focus with it.
  it("keeps the cursor's row in the page while the list draws others", () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ name: `p${i}`, ns: "a", node: "n", restarts: 0 }));
    render(
      <MemoryRouter>
        <DataList<Pod> rows={many} rowKey={(r) => r.name} columns={[{ id: "name", header: "Name", width: "1fr", render: (r) => r.name }]} label="Pods" focusedKey="p2" />
      </MemoryRouter>,
    );
    const list = screen.getByRole("grid");
    expect(screen.getByText("p2")).toBeInTheDocument();
    // Scrolled far down, the list draws the rows there, and the cursor's.
    Object.defineProperty(list, "scrollTop", { configurable: true, value: 12_000 });
    act(() => { fireEvent.scroll(list); });
    expect(screen.queryByText("p0")).toBeNull();
    expect(screen.getAllByRole("row").length).toBeLessThan(100);
    const cursor = screen.getByText("p2").closest("[role=row]")!;
    expect(cursor).toHaveAttribute("tabindex", "0");
  });
});
