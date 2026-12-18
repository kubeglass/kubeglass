// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useListFilterParam } from "@/hooks/useDraftSearchParam";
import { useAppStore } from "@/stores/appStore";
import { useTerminalStore } from "@/stores/terminalStore";

import { ColonCommands } from "../ColonCommands";

function Where() {
  const l = useLocation();
  return <div data-testid="where">{l.pathname + l.search}</div>;
}

describe(":filter", () => {
  it("filters the list and keeps the rest of the address: its cluster and namespace", () => {
    render(
      <MemoryRouter initialEntries={["/resources/pods?ctx=prod&ns=shop"]}>
        <Routes>
          <Route path="*" element={<><ColonCommands visible onClose={() => {}} /><Where /></>} />
        </Routes>
      </MemoryRouter>,
    );
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "filter app=web" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const where = new URL(`http://x${screen.getByTestId("where").textContent}`);
    expect(where.pathname).toBe("/resources/pods");
    expect(Object.fromEntries(where.searchParams)).toEqual({ ctx: "prod", ns: "shop", q: "app=web" });
  });
});

// On GitOps' Clusters view, :filter filtered the hidden applications table (?q).
it(":filter filters the list on screen where a page has several", () => {
  function ClustersView() {
    useListFilterParam("q-clusters");
    return null;
  }
  render(
    <MemoryRouter initialEntries={["/apps?tab=gitops&view=clusters"]}>
      <Routes>
        <Route path="*" element={<><ClustersView /><ColonCommands visible onClose={() => {}} /><Where /></>} />
      </Routes>
    </MemoryRouter>,
  );
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: "filter prod" } });
  fireEvent.keyDown(input, { key: "Enter" });
  const where = new URL(`http://x${screen.getByTestId("where").textContent}`);
  expect(Object.fromEntries(where.searchParams)).toEqual({ tab: "gitops", view: "clusters", "q-clusters": "prod" });
});

describe("the terminal's own words and the palette's", () => {
  afterEach(() => {
    useAppStore.setState({ commandPaletteOpen: false, commandPaletteInitialSearch: "" });
    useTerminalStore.setState({ layout: "tabs", isPanelOpen: false });
  });

  const typeAndRun = (value: string, onClose = vi.fn()) => {
    render(<MemoryRouter><ColonCommands visible onClose={onClose} /></MemoryRouter>);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: "Enter" });
    return onClose;
  };

  it("runs its own commands, completed by their start", () => {
    typeAndRun("vsp");
    expect(useTerminalStore.getState().layout).toBe("split-v");
  });

  it("sends any other word to the command palette's :, where it means the same as from the page", () => {
    const onClose = typeAndRun("events");
    expect(onClose).toHaveBeenCalled();
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
    expect(useAppStore.getState().commandPaletteInitialSearch).toBe(":events");
  });

  it("sends a word with what follows it, as :ctx prod", () => {
    typeAndRun("ctx prod");
    expect(useAppStore.getState().commandPaletteInitialSearch).toBe(":ctx prod");
  });

  it("doesn't take a word for a command that only has its letters", () => {
    render(<MemoryRouter><ColonCommands visible onClose={() => {}} /></MemoryRouter>);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "po" } });
    // :export has p and o, but only :po in the palette is offered.
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([":poOpen in the command palette↵"]);
  });
});
