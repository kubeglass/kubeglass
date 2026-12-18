// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";

import { NotFoundPage } from "../NotFoundPage";

afterEach(() => {
  useAppStore.setState({ commandPaletteOpen: false });
  vi.restoreAllMocks();
});

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <NotFoundPage />
    </MemoryRouter>,
  );
}

describe("NotFoundPage", () => {
  // Nothing is looked up for an address no route matches: no "we looked in
  // every namespace", and no kubectl output that never ran.
  it("says there's no page at the address asked for, without claiming a lookup", () => {
    renderAt("/resources/podz");
    expect(screen.getByRole("heading", { name: "No page at this address" })).toBeTruthy();
    expect(screen.getByText((_, el) => el?.tagName === "P" && el.textContent === "There's no KubeGlass page at /resources/podz. The link may be old or mistyped.")).toBeTruthy();
    expect(screen.getByText("/resources/podz").tagName).toBe("CODE");
    expect(screen.queryByText(/kubectl get page/)).toBeNull();
    expect(screen.queryByText(/every namespace/)).toBeNull();
  });

  it("links to the Overview and opens the command palette", () => {
    renderAt("/nope");
    expect(screen.getByRole("link", { name: "Overview" }).getAttribute("href")).toBe("/");
    fireEvent.click(screen.getByRole("button", { name: "Search with the command palette" }));
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
  });

  // In a tab opened on a wrong address there is no page to go back to, and Go back did nothing.
  it("goes to the Overview when the tab has no page to go back to, and back when it has", () => {
    function Where() { return <p>at {useLocation().pathname}</p>; }
    const app = (entries: string[]) => (
      <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
        <Routes><Route path="*" element={<><NotFoundPage /><Where /></>} /></Routes>
      </MemoryRouter>
    );
    vi.spyOn(window.history, "length", "get").mockReturnValue(1);
    const first = render(app(["/nope"]));
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(screen.getByText("at /")).toBeInTheDocument();
    first.unmount();

    vi.spyOn(window.history, "length", "get").mockReturnValue(2);
    render(app(["/resources/pods", "/nope"]));
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(screen.getByText("at /resources/pods")).toBeInTheDocument();
  });
});
