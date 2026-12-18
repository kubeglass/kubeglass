// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A list keeps your place while it changes, as k9s does: objects that come
 * or go above the rows on screen don't move those rows, the list scrolls to
 * the cursor's row only when the cursor moves, and the keyboard's focus and
 * its bubble stay with the cursor's row.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type DataColumn, DataList, type SortState } from "../DataList";
import { DataTable, type TableColumn } from "../DataTable";
import { useListKeyboard } from "../useListKeyboard";

interface Obj { name: string }

const objects = (prefix: string, n: number): Obj[] => Array.from({ length: n }, (_, i) => ({ name: `${prefix}${String(i).padStart(3, "0")}` }));
const columns: DataColumn<Obj>[] = [{ id: "name", header: "Name", width: "minmax(10rem, 1fr)", render: (r) => <span className="truncate">{r.name}</span> }];

const ROW = 36;
const HEADER = 33;
const HEIGHT = 800;
/** The rows' height in the page's flow, which the browser may give in half pixels. */
let flowRow = ROW;
/** A virtual row's height as the browser measures it, which the virtualizer estimates at ROW. */
let virtualRow = ROW;

const box = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 1200, width: 1200, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

/**
 * jsdom lays nothing out: the grid is 800 px tall at the window's top, its
 * header 33 px, and each row 36 px, where its index or its virtual offset
 * puts it, less the grid's scroll.
 */
function layOut() {
  const sizes = (["offsetHeight", "clientHeight", "scrollHeight"] as const).map((p) => [p, Object.getOwnPropertyDescriptor(HTMLElement.prototype, p)] as const);
  const scrollTo = Element.prototype.scrollTo;
  const offsetHeight = (el: HTMLElement) => {
    if (el.getAttribute("role") === "grid") return HEIGHT;
    if (el.classList.contains("kg-list-header")) return HEADER;
    if (!el.matches("[role=row][data-index]")) return 0;
    return el.style.transform ? virtualRow : Math.round(flowRow);
  };
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get(this: HTMLElement) { return offsetHeight(this); } });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get(this: HTMLElement) { return offsetHeight(this); } });
  // The grid's content: the header and the rows, a virtual list's as tall as its rowgroup says.
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.getAttribute("role") !== "grid") return offsetHeight(this);
      const group = this.querySelector<HTMLElement>("[role=rowgroup]");
      const rows = group?.style.height ? parseFloat(group.style.height) : (group?.querySelectorAll("[role=row]").length ?? 0) * flowRow;
      return HEADER + rows;
    },
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const grid = this.closest<HTMLElement>("[role=grid]");
    if (!grid) return box(0, 0);
    if (this === grid) return box(0, HEIGHT);
    if (this.classList.contains("kg-list-header")) return box(0, HEADER);
    if (this.getAttribute("role") === "rowgroup") return box(HEADER - grid.scrollTop, 0);
    const row = this.closest<HTMLElement>("[role=row][data-index]");
    if (!row) return box(0, 0);
    const moved = /translateY\((-?[\d.]+)px\)/.exec(row.style.transform);
    const y = moved ? Number(moved[1]) : Number(row.dataset.index) * flowRow;
    return box(HEADER + y - grid.scrollTop, moved ? virtualRow : flowRow);
  });
  // The browser scrolls; the scroll event comes after, as the test fires it.
  Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
    if (typeof options === "object" && options.top !== undefined) this.scrollTop = options.top;
  };
  // The browser scrolls by whole pixels.
  const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    get(this: HTMLElement) { return scrollTop.get!.call(this) as number; },
    set(this: HTMLElement, v: number) { scrollTop.set!.call(this, Math.round(v)); },
  });
  return () => {
    flowRow = ROW;
    virtualRow = ROW;
    Reflect.deleteProperty(HTMLElement.prototype, "scrollTop");
    for (const [p, d] of sizes) {
      // Those that were the element's, not HTMLElement's, come back from it.
      if (d) Object.defineProperty(HTMLElement.prototype, p, d);
      else Reflect.deleteProperty(HTMLElement.prototype, p);
    }
    Element.prototype.scrollTo = scrollTo;
  };
}

function List({ rows, focused, onFocus, sort, filterKey }: { rows: Obj[]; focused?: string; onFocus?: (key: string) => void; sort?: SortState; filterKey?: string }) {
  return (
    <MemoryRouter>
      <DataList<Obj> rows={rows} rowKey={(r) => r.name} columns={columns} label="ConfigMaps" focusedKey={focused} onFocus={onFocus ?? (() => undefined)} sort={sort} onSort={sort ? () => undefined : undefined} filterKey={filterKey} />
    </MemoryRouter>
  );
}

/** A list with the list's keys, as a page has it. */
function Keyed({ rows }: { rows: Obj[] }) {
  const [focused, setFocused] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  useListKeyboard({ rows, rowKey: (r) => r.name, focusedKey: focused, setFocusedKey: setFocused, clear: () => setFocused(undefined), root });
  return (
    <MemoryRouter>
      <div ref={root}>
        <DataList<Obj> rows={rows} rowKey={(r) => r.name} columns={columns} label="ConfigMaps" focusedKey={focused} onFocus={setFocused} />
      </div>
    </MemoryRouter>
  );
}

const grid = () => screen.getByRole("grid");
const rowOf = (name: string) => screen.getByText(name).closest<HTMLElement>("[role=row]")!;
/** The rows the list shows, top to bottom: those below the header and above the grid's bottom edge. */
const onScreen = () => [...grid().querySelectorAll<HTMLElement>("[role=row][data-index]")]
  .map((el) => ({ name: el.textContent ?? "", top: el.getBoundingClientRect().top }))
  .filter((r) => r.top + ROW > HEADER && r.top < HEIGHT)
  .sort((a, b) => a.top - b.top);
/** Scrolls the grid as the wheel would. */
const scrollTo = (top: number) => act(() => {
  grid().scrollTop = top;
  fireEvent.scroll(grid());
});
/** The scroll event the browser sends after the list moved itself. */
const scrolled = () => act(() => { fireEvent.scroll(grid()); });
const nextFrame = () => act(async () => { await new Promise((r) => requestAnimationFrame(() => r(undefined))); });
/** Past the end of a scroll: the virtualizer measures rows again, and the list notes the first row on screen. */
const scrollEnds = () => act(async () => { await new Promise((r) => setTimeout(r, 200)); });

let restore: () => void;
beforeEach(() => { restore = layOut(); });
afterEach(() => {
  restore();
  vi.restoreAllMocks();
});

describe("DataList while objects come and go", () => {
  // A ConfigMaps list of 400 is virtual: only the rows on screen are in the page.
  const many = objects("cm-", 400);
  const newer = objects("aaa-", 25);

  it("keeps the rows on screen where they are when objects come or go above them, in a long list", () => {
    // The cursor is on row 5 (the pointer or the keys left it there), far above the screen.
    const { rerender } = render(<List rows={many} focused="cm-005" />);
    scrollTo(200 * ROW);
    expect(onScreen()[0]).toEqual({ name: "cm-200", top: HEADER });

    // 25 objects that sort first: the rows on screen stay, the list grows above them.
    rerender(<List rows={[...newer, ...many]} focused="cm-005" />);
    expect(grid().scrollTop).toBe(225 * ROW);
    scrolled();
    expect(onScreen()[0]).toEqual({ name: "cm-200", top: HEADER });

    // And when they go again.
    rerender(<List rows={many} focused="cm-005" />);
    expect(grid().scrollTop).toBe(200 * ROW);
    scrolled();
    expect(onScreen()[0]).toEqual({ name: "cm-200", top: HEADER });
  });

  it("keeps the rows on screen where they are in a short list too", () => {
    const some = objects("cm-", 100);
    const { rerender } = render(<List rows={some} />);
    scrollTo(50 * ROW);
    expect(onScreen()[0]?.name).toBe("cm-050");
    rerender(<List rows={[...newer.slice(0, 5), ...some]} />);
    expect(grid().scrollTop).toBe(55 * ROW);
    expect(onScreen()[0]).toEqual({ name: "cm-050", top: HEADER });
    rerender(<List rows={some.filter((r) => r.name !== "cm-010" && r.name !== "cm-020")} />);
    expect(grid().scrollTop).toBe(48 * ROW);
    expect(onScreen()[0]).toEqual({ name: "cm-050", top: HEADER });
  });

  // Rows of 32.5 px, a whole pixel of scroll: each one that came and went left the rows a pixel higher.
  it("keeps them there as rows of half pixels come and go many times", () => {
    flowRow = 32.5;
    const some = objects("cm-", 100);
    const { rerender } = render(<List rows={some} />);
    scrollTo(1625);
    const start = onScreen()[0]!;
    for (let i = 0; i < 20; i++) {
      rerender(<List rows={[{ name: `aaa-${i}` }, ...some]} />);
      rerender(<List rows={some} />);
    }
    expect(onScreen()[0]!.name).toBe(start.name);
    expect(Math.abs(onScreen()[0]!.top - start.top)).toBeLessThanOrEqual(0.5);
  });

  it("shows new rows at the top while the list is at its top", () => {
    const { rerender } = render(<List rows={many} />);
    rerender(<List rows={[...newer, ...many]} />);
    expect(grid().scrollTop).toBe(0);
    expect(onScreen()[0]?.name).toBe("aaa-000");
  });

  it("doesn't follow a row on screen that moves on its own, as one does when its value changes", () => {
    const { rerender } = render(<List rows={many} />);
    scrollTo(200 * ROW);
    const next = rowOf("cm-201").getBoundingClientRect().top;
    // Sorted by CPU, say, cm-200 now goes last; the rows after it stay put.
    rerender(<List rows={[...many.filter((r) => r.name !== "cm-200"), many[200]!]} />);
    scrolled();
    expect(rowOf("cm-201").getBoundingClientRect().top).toBe(next);
    expect(grid().scrollTop).toBe(199 * ROW);
  });

  // Rows measure 33 px against the virtualizer's 36 px estimate. A row that
  // comes in next to the screen is measured as it is drawn, and the
  // virtualizer scrolls by the 3 px itself: counted at 36 px on top of that,
  // each such row left the rows on screen 3 px higher.
  it("keeps the rows on screen in place when a row comes in next to the screen and is measured", async () => {
    virtualRow = 33;
    const { rerender } = render(<List rows={many} />);
    scrollTo(200 * ROW);
    await scrollEnds();
    const start = onScreen()[0]!;
    let rows = many;
    for (const [i, name] of ["cm-196a", "cm-193a", "cm-198a"].entries()) {
      const at = rows.findIndex((r) => r.name === name.slice(0, 6)) + 1;
      rows = [...rows.slice(0, at), { name }, ...rows.slice(at)];
      rerender(<List rows={rows} />);
      scrolled();
      await scrollEnds();
      expect(onScreen()[0], `after ${i + 1}`).toEqual(start);
    }
  });

  // Two replicas whose CPU rises together, or two pods of a ReplicaSet that crash together in the worst-first order.
  it("doesn't follow two rows on screen that move far together", () => {
    const { rerender } = render(<List rows={many} />);
    scrollTo(200 * ROW);
    const stayed = rowOf("cm-202").getBoundingClientRect().top;
    rerender(<List rows={[many[200]!, many[201]!, ...many.filter((r) => r.name !== "cm-200" && r.name !== "cm-201")]} />);
    scrolled();
    expect(grid().scrollTop).toBe(200 * ROW);
    expect(rowOf("cm-202").getBoundingClientRect().top).toBe(stayed);
  });

  it("doesn't follow them in a short list either", () => {
    const some = objects("cm-", 100);
    const { rerender } = render(<List rows={some} />);
    scrollTo(50 * ROW);
    const stayed = rowOf("cm-052").getBoundingClientRect().top;
    rerender(<List rows={[some[50]!, some[51]!, ...some.filter((r) => r.name !== "cm-050" && r.name !== "cm-051")]} />);
    expect(grid().scrollTop).toBe(50 * ROW);
    expect(rowOf("cm-052").getBoundingClientRect().top).toBe(stayed);
  });

  // An object inserted among the rows on screen moves the fewer of them: here the eight above it.
  it("keeps most of the rows on screen in place when one comes in among them", () => {
    const { rerender } = render(<List rows={many} />);
    scrollTo(200 * ROW);
    const below = rowOf("cm-210").getBoundingClientRect().top;
    rerender(<List rows={[...many.slice(0, 208), { name: "cm-207a" }, ...many.slice(208)]} />);
    scrolled();
    expect(rowOf("cm-210").getBoundingClientRect().top).toBe(below);
  });

  // A StatefulSet's pod with the cursor, deleted and made again under its name while you look elsewhere.
  it("doesn't scroll back to the cursor's row when its object comes back under the same name", () => {
    const { rerender } = render(<List rows={many} focused="cm-005" />);
    scrollTo(200 * ROW);
    rerender(<List rows={many.filter((r) => r.name !== "cm-005")} focused="cm-005" />);
    scrolled();
    const first = onScreen()[0];
    rerender(<List rows={many} focused="cm-005" />);
    scrolled();
    expect(onScreen()[0]).toEqual(first);
  });

  // "/" and a filter that hides the cursor's row, then Escape: the row comes back, and so does the list to it.
  it("shows the cursor's row again when the filter that hid it is cleared", () => {
    const { rerender } = render(<List rows={many} focused="cm-300" filterKey="" />);
    scrollTo(295 * ROW);
    rerender(<List rows={many.slice(0, 100)} focused="cm-300" filterKey="cm-0" />);
    // The browser keeps the scroll within the shorter list.
    const most = HEADER + 100 * ROW - HEIGHT;
    if (grid().scrollTop > most) scrollTo(most);
    rerender(<List rows={many} focused="cm-300" filterKey="" />);
    scrolled();
    expect(onScreen().map((r) => r.name)).toContain("cm-300");
  });

  // Shift-N or a click on Name with the cursor on screen: the cursor's row stays in view.
  it("shows the cursor's row when the sort changes", () => {
    const { rerender } = render(<List rows={many} focused="cm-005" sort={{ column: "name", dir: "asc" }} />);
    rerender(<List rows={[...many].reverse()} focused="cm-005" sort={{ column: "name", dir: "desc" }} />);
    scrolled();
    expect(onScreen().map((r) => r.name)).toContain("cm-005");
  });

  // From row 300, "cm-0" leaves none of the rows on screen: the list showed the last of its 100 matches.
  it("starts at its top when the filter changes and leaves the cursor's row out", () => {
    const { rerender } = render(<List rows={many} focused="cm-300" filterKey="" />);
    scrollTo(295 * ROW);
    rerender(<List rows={many.slice(0, 100)} focused="cm-300" filterKey="cm-0" />);
    expect(grid().scrollTop).toBe(0);
    expect(onScreen()[0]?.name).toBe("cm-000");
  });

  // z, or a status or label filter, hides the cursor's row; you scroll the
  // matches; the cursor's object starts to match (a pod that starts crashing).
  it("doesn't pull the list to the cursor's row when its object comes into the filter on its own", () => {
    const { rerender } = render(<List rows={many} focused="cm-005" filterKey="" />);
    const matches = many.filter((r) => r.name !== "cm-005");
    rerender(<List rows={matches} focused="cm-005" filterKey="z" />);
    scrollTo(200 * ROW);
    const first = onScreen()[0];
    rerender(<List rows={many} focused="cm-005" filterKey="z" />);
    scrolled();
    expect(onScreen()[0]).toEqual(first);
  });

  // A space typed in an empty filter leaves the rows as they were.
  it("doesn't pull the list to the cursor's row later after a filter change that kept the rows", () => {
    const { rerender } = render(<List rows={many} focused="cm-005" filterKey="" />);
    rerender(<List rows={many} focused="cm-005" filterKey=" " />);
    scrollTo(200 * ROW);
    const first = onScreen()[0];
    rerender(<List rows={[...many, { name: "zz-new" }]} focused="cm-005" filterKey=" " />);
    scrolled();
    expect(onScreen()[0]).toEqual(first);
  });

  // A header click with no cursor from far down showed the middle of the new order.
  it("starts at its top when the sort changes and there is no cursor", () => {
    const { rerender } = render(<List rows={many} sort={{ column: "name", dir: "asc" }} />);
    scrollTo(200 * ROW);
    rerender(<List rows={[...many].reverse()} sort={{ column: "name", dir: "desc" }} />);
    expect(grid().scrollTop).toBe(0);
    expect(onScreen()[0]?.name).toBe("cm-399");
  });

  // Applications' Need attention, GitOps' sync and health, Images' Only :latest: filters a page applies to a table's rows.
  it("starts a table at its top when the page's own filter changes", () => {
    const tableColumns: TableColumn<Obj>[] = [{ key: "name", label: "Name", render: (r) => r.name }];
    const table = (rows: Obj[], filterKey: string) => (
      <MemoryRouter>
        <DataTable<Obj> columns={tableColumns} data={rows} rowKey={(r) => r.name} label="ConfigMaps" filterKey={filterKey} />
      </MemoryRouter>
    );
    const { rerender } = render(table(many, ""));
    scrollTo(200 * ROW);
    rerender(table(many.filter((r) => r.name < "cm-100"), "problems"));
    expect(grid().scrollTop).toBe(0);
    expect(onScreen()[0]?.name).toBe("cm-000");
  });

  it("scrolls to the cursor's row when the cursor moves", () => {
    const { rerender } = render(<List rows={many} focused="cm-005" />);
    scrollTo(200 * ROW);
    rerender(<List rows={many} focused="cm-350" />);
    scrolled();
    expect(onScreen().map((r) => r.name)).toContain("cm-350");
  });
});

describe("DataList's cursor", () => {
  const many = objects("cm-", 400);

  // k9s has no pointer; here the pointer marks the row under it and the cursor stays the keys'.
  it("stays where the keys put it while the pointer passes over rows", () => {
    render(<Keyed rows={many} />);
    fireEvent.keyDown(document.body, { key: "j" });
    expect(rowOf("cm-000")).toHaveAttribute("data-focused");
    fireEvent.mouseMove(rowOf("cm-003"));
    expect(rowOf("cm-000")).toHaveAttribute("data-focused");
    expect(rowOf("cm-003")).not.toHaveAttribute("data-focused");
  });

  // Tab into a list scrolled with the wheel lands where you are looking, as j does.
  it("makes the first row on screen the list's Tab stop while there is none, in a long list", async () => {
    render(<Keyed rows={many} />);
    expect(rowOf("cm-000")).toHaveAttribute("tabindex", "0");
    // Not the grid: Firefox makes a scroller a Tab stop of its own.
    expect(grid()).toHaveAttribute("tabindex", "-1");
    scrollTo(200 * ROW);
    await scrollEnds();
    expect(rowOf("cm-200")).toHaveAttribute("tabindex", "0");
    expect(grid().querySelectorAll("[role=row][tabindex='0']")).toHaveLength(1);
    // Scrolled on with a flick, it follows within a frame: a Tab right after doesn't scroll the list back.
    scrollTo(300 * ROW);
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(rowOf("cm-300")).toHaveAttribute("tabindex", "0");
    // And a Tab in the same frame as the scroll, before the browser moves the focus.
    scrollTo(350 * ROW);
    fireEvent.keyDown(document.body, { key: "Tab" });
    expect(rowOf("cm-350")).toHaveAttribute("tabindex", "0");
  });

  // Focus scrolls a row half under the header into view; Firefox scrolled a short list ten rows for it.
  it("passes over a row half under the header for the next, so Tab doesn't scroll the list", async () => {
    render(<Keyed rows={many} />);
    scrollTo(200 * ROW + 10);
    await scrollEnds();
    expect(rowOf("cm-201")).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(document.body, { key: "j" });
    expect(rowOf("cm-201")).toHaveAttribute("data-focused");
  });

  it("does the same in a short list", async () => {
    render(<Keyed rows={objects("cm-", 100)} />);
    scrollTo(50 * ROW);
    await scrollEnds();
    expect(rowOf("cm-050")).toHaveAttribute("tabindex", "0");
    expect(rowOf("cm-000")).toHaveAttribute("tabindex", "-1");
  });

  it("starts from the first row on screen while there is none", () => {
    render(<Keyed rows={many} />);
    scrollTo(200 * ROW);
    fireEvent.keyDown(document.body, { key: "j" });
    expect(rowOf("cm-200")).toHaveAttribute("data-focused");
    expect(grid().scrollTop).toBe(200 * ROW);
  });
});

describe("DataList's focus on a header", () => {
  const some = objects("cm-", 400);

  /** A list sorted by a header click, with the list's keys, as a page has it. */
  function Sorting() {
    const [sort, setSort] = useState<SortState>({ column: "name", dir: "asc" });
    const [focused, setFocused] = useState<string | undefined>("cm-005");
    const root = useRef<HTMLDivElement>(null);
    const rows = sort.dir === "asc" ? some : [...some].reverse();
    useListKeyboard({ rows, rowKey: (r) => r.name, focusedKey: focused, setFocusedKey: setFocused, clear: () => setFocused(undefined), root });
    return (
      <MemoryRouter>
        <div ref={root}>
          <DataList<Obj> rows={rows} rowKey={(r) => r.name} columns={[{ ...columns[0]!, sortable: true }]} label="ConfigMaps" focusedKey={focused} onFocus={setFocused} sort={sort} onSort={() => setSort((x) => ({ column: "name", dir: x.dir === "asc" ? "desc" : "asc" }))} />
        </div>
      </MemoryRouter>
    );
  }
  const header = () => screen.getByRole("button", { name: /Name/ });

  // The grid pattern keeps the focus on the header that sorted; it went to the cursor's row at the list's other end.
  it("stays on the header button that sorted the list", async () => {
    render(<Sorting />);
    act(() => header().focus());
    fireEvent.click(header());
    await nextFrame();
    await nextFrame();
    expect(document.activeElement).toBe(header());
    // And the list shows the cursor's row in the new order.
    scrolled();
    expect(onScreen().map((r) => r.name)).toContain("cm-005");
  });

  it("goes to the cursor's row when a key moves the cursor", async () => {
    render(<Sorting />);
    act(() => header().focus());
    fireEvent.keyDown(header(), { key: "j" });
    await nextFrame();
    expect(document.activeElement).toBe(rowOf("cm-006"));
  });
});

describe("DataList's focus as the keys jump", () => {
  const many = objects("cm-", 400);

  // G, gg, Home and End move the cursor far; the row with the focus leaves the page as the list scrolls.
  it("puts the focus on the row G goes to in a long list", async () => {
    const { rerender } = render(<List rows={many} focused="cm-000" />);
    act(() => rowOf("cm-000").focus());
    rerender(<List rows={many} focused="cm-399" />);
    scrolled();
    await nextFrame();
    expect(screen.queryByText("cm-000")).toBeNull();
    expect(document.activeElement).toBe(rowOf("cm-399"));

    rerender(<List rows={many} focused="cm-000" />);
    scrolled();
    await nextFrame();
    expect(document.activeElement).toBe(rowOf("cm-000"));
  });
});

describe("DataList's bubble for the keyboard", () => {
  // The bubble shows a row's cut text while the keyboard's focus is on the row.
  beforeEach(() => {
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
      return selector === ":focus-visible" ? this === document.activeElement : matches.call(this, selector);
    });
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("truncate") ? 200 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("truncate") ? 60 : 0;
    });
  });
  const tip = () => document.querySelector<HTMLElement>("[data-list-tip]");

  it("follows its row as the list changes, and goes when the row does", () => {
    const some = objects("ev-", 5);
    const { rerender } = render(<List rows={some} focused="ev-002" />);
    act(() => rowOf("ev-002").focus());
    expect(tip()).toHaveTextContent("Name: ev-002");
    const top = rowOf("ev-002").getBoundingClientRect().bottom;
    expect(tip()!.style.top).toBe(`${top}px`);

    // A newer event above it: the row moves down a row, and its bubble with it.
    rerender(<List rows={[{ name: "ev-new" }, ...some]} focused="ev-002" />);
    expect(tip()!.style.top).toBe(`${top + ROW}px`);

    // The event goes: the focus goes with its row, and so does the bubble.
    rerender(<List rows={some.filter((r) => r.name !== "ev-002")} focused="ev-002" />);
    expect(tip()).toBeNull();
  });
});
