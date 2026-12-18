// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * After an update a page whose code was gone offered only Retry, which
 * can't work: React.lazy keeps the failed import, and the old file is gone
 * from the server. Only a reload, which fetches the new page, can.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ErrorBoundary, isChunkError, MissingCodeBoundary, RouteErrorBoundary, SectionErrorBoundary } from "../ErrorBoundary";

const CHUNK = "Failed to fetch dynamically imported module: https://kubeglass.example/assets/SettingsPage-1a2b3c.js";

function Missing(): never {
  throw new TypeError(CHUNK);
}

describe("a page whose code is gone", () => {
  const reload = vi.fn();
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("location", { ...window.location, reload });
    reload.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("is told apart from other errors, in each browser's words", () => {
    expect(isChunkError(new TypeError(CHUNK))).toBe(true);
    expect(isChunkError(new TypeError("error loading dynamically imported module: x.js"))).toBe(true);
    expect(isChunkError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isChunkError(new Error("Unable to preload CSS for /assets/x.css"))).toBe(true);
    expect(isChunkError(new TypeError("Failed to fetch"))).toBe(false);
    expect(isChunkError(new TypeError("Cannot read properties of undefined (reading 'loading')"))).toBe(false);
  });

  it("offers Reload page first on a route, not a Retry that can't work", () => {
    render(<MemoryRouter><RouteErrorBoundary><Missing /></RouteErrorBoundary></MemoryRouter>);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    const button = screen.getByRole("button", { name: "Reload page" });
    expect(button).toHaveClass("kg-btn-primary");
    fireEvent.click(button);
    expect(reload).toHaveBeenCalled();
  });

  it("offers Reload page first in the app's own boundary", () => {
    render(<ErrorBoundary><Missing /></ErrorBoundary>);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reload page" })).toHaveClass("kg-btn-primary");
  });

  it("isn't retried on its own in a section, which offers Reload page", () => {
    vi.useFakeTimers();
    render(<SectionErrorBoundary name="Inbox"><Missing /></SectionErrorBoundary>);
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(CHUNK);
    fireEvent.click(screen.getByRole("button", { name: "Reload page" }));
    expect(reload).toHaveBeenCalled();
  });

  it("draws nothing in place of an overlay whose code is gone, given a null fallback", () => {
    const { container } = render(<div><ErrorBoundary fallback={null}><Missing /></ErrorBoundary><p>The rest of the app</p></div>);
    expect(container).toHaveTextContent(/^The rest of the app$/);
  });

  // A bell or undo toast that failed to render for any other reason went silently, for the rest of the session.
  it("leaves out an overlay whose code is gone, and hands any other error to the boundary above", () => {
    function Broken(): never {
      throw new Error("Cannot read properties of undefined (reading 'tone')");
    }
    const { container, unmount } = render(<ErrorBoundary fallback={<p>The app's error</p>}><div><MissingCodeBoundary><Missing /></MissingCodeBoundary><p>The rest of the app</p></div></ErrorBoundary>);
    expect(container).toHaveTextContent(/^The rest of the app$/);
    unmount();
    render(<ErrorBoundary fallback={<p>The app's error</p>}><div><MissingCodeBoundary><Broken /></MissingCodeBoundary><p>The rest of the app</p></div></ErrorBoundary>);
    expect(screen.getByText("The app's error")).toBeInTheDocument();
  });
});
