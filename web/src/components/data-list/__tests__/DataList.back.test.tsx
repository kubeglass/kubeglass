// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Below 1280 px (and on phones) an object opens on its own page, so the list
// goes away; Back put it at its top with the cursor on no row.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type DataColumn, DataList } from "../DataList";
import { ListPlacesProvider } from "../listPlaces";

interface Pod { name: string }
const rows: Pod[] = Array.from({ length: 300 }, (_, i) => ({ name: `web-${i}` }));
const columns: DataColumn<Pod>[] = [{ id: "name", header: "Name", width: "minmax(10rem, 1fr)", render: (r) => r.name }];

function Pods() {
  const [focused, setFocused] = useState<string>();
  return <DataList rows={rows} rowKey={(r) => r.name} columns={columns} label="Pods" focusedKey={focused} onFocus={setFocused} rowHref={(r) => `/pods/${r.name}`} />;
}

const frames = () => act(() => new Promise((r) => setTimeout(r, 50)));

describe("DataList on Back", () => {
  const scrollTo = Element.prototype.scrollTo;
  const sizes = (["offsetHeight", "offsetWidth"] as const).map((p) => [p, Object.getOwnPropertyDescriptor(HTMLElement.prototype, p)] as const);
  beforeEach(() => {
    // jsdom doesn't scroll or lay out; the test setup makes scrollTo do nothing.
    Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
      if (typeof options === "object" && options.top !== undefined) this.scrollTop = options.top;
    };
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 800 });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 1200 });
    // The virtualizer reads the scroller's client height.
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
  });
  afterEach(() => {
    Element.prototype.scrollTo = scrollTo;
    for (const [p, d] of sizes) if (d) Object.defineProperty(HTMLElement.prototype, p, d);
    Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  });

  function openList() {
    const router = createMemoryRouter([{ path: "/pods", element: <Pods /> }, { path: "/pods/:name", element: <p>a pod</p> }], { initialEntries: ["/pods"] });
    render(<ListPlacesProvider><RouterProvider router={router} /></ListPlacesProvider>);
    const grid = screen.getByRole("grid");
    grid.scrollTop = 900;
    fireEvent.scroll(grid);
    // A click on the row: its link takes the focus, and the cursor with it.
    const row = screen.getAllByRole("row").find((r) => r.dataset.index === "10")!;
    act(() => row.focus());
    expect(row).toHaveAttribute("data-focused");
    return router;
  }

  it("comes back where it was, with the cursor on the row that was opened", async () => {
    const router = openList();
    await act(() => router.navigate("/pods/web-10"));
    expect(screen.getByText("a pod")).toBeInTheDocument();

    await act(() => router.navigate(-1));
    await frames();
    expect(screen.getByRole("grid").scrollTop).toBe(900);
    expect(screen.getAllByRole("row").find((r) => r.hasAttribute("data-focused"))?.dataset.index).toBe("10");
  });

  it("starts at the top when the list is opened again", async () => {
    const router = openList();
    await act(() => router.navigate("/pods/web-10"));
    await act(() => router.navigate("/pods"));
    await frames();
    expect(screen.getByRole("grid").scrollTop).toBe(0);
    expect(screen.getAllByRole("row").some((r) => r.hasAttribute("data-focused"))).toBe(false);
  });
});
