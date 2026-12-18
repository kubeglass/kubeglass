// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useDraftSearchParam } from "../useDraftSearchParam";

function Box() {
  const { draft, setDraft } = useDraftSearchParam("q");
  const location = useLocation();
  return (
    <>
      <input aria-label="filter" value={draft} onChange={(e) => setDraft(e.target.value)} />
      <output aria-label="address">{location.search}</output>
    </>
  );
}

describe("useDraftSearchParam", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const setup = (url = "/list") => {
    const router = createMemoryRouter([{ path: "/list", element: <Box /> }], { initialEntries: [url] });
    render(<RouterProvider router={router} />);
    return router;
  };

  it("keeps every letter typed, however fast, and writes the address once typing rests", () => {
    setup();
    const box = screen.getByLabelText("filter");
    let text = "";
    for (const c of "api-gateway") {
      text += c;
      fireEvent.change(box, { target: { value: text } });
      act(() => { vi.advanceTimersByTime(10); });
    }
    expect(box).toHaveValue("api-gateway");
    expect(screen.getByLabelText("address")).toHaveTextContent("");
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.getByLabelText("address")).toHaveTextContent("?q=api-gateway");
    expect(box).toHaveValue("api-gateway");
  });

  it("clears the address at once", () => {
    setup("/list?q=web");
    const box = screen.getByLabelText("filter");
    expect(box).toHaveValue("web");
    fireEvent.change(box, { target: { value: "" } });
    expect(screen.getByLabelText("address")).toHaveTextContent("");
  });

  // A preset picked in the PromQL page while a keystroke's write was due
  // was replaced by the typed text a moment later.
  it("drops a write still due when the address changes from elsewhere", async () => {
    const router = setup("/list");
    fireEvent.change(screen.getByLabelText("filter"), { target: { value: "typed" } });
    await act(async () => { await router.navigate("/list?q=picked", { replace: true }); });
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.getByLabelText("address")).toHaveTextContent("?q=picked");
    expect(screen.getByLabelText("filter")).toHaveValue("picked");
  });

  // A keystroke between the hook's write and the router's render of it took
  // the address before the write as where it started, and was dropped.
  it("writes a keystroke that comes before the router shows the last write", () => {
    setup("/list");
    const box = screen.getByLabelText("filter");
    act(() => {
      fireEvent.change(box, { target: { value: "a" } });
      vi.advanceTimersByTime(150);
      fireEvent.change(box, { target: { value: "ab" } });
    });
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByLabelText("address")).toHaveTextContent("?q=ab");
    expect(box).toHaveValue("ab");
  });

  // The write due was compared with the hook's last write, which a change
  // from elsewhere could land back on: the box said a, the address ?q=xy.
  it("drops a write still due when a change from elsewhere lands on the hook's last write", async () => {
    const router = setup("/list");
    const box = screen.getByLabelText("filter");
    fireEvent.change(box, { target: { value: "a" } });
    act(() => { vi.advanceTimersByTime(200); });
    await act(async () => { await router.navigate("/list?q=x", { replace: true }); });
    fireEvent.change(box, { target: { value: "xy" } });
    await act(async () => { await router.navigate("/list?q=a", { replace: true }); });
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.getByLabelText("address")).toHaveTextContent("?q=a");
    expect(box).toHaveValue("a");
  });

  it("follows the address when it changes from elsewhere", async () => {
    const router = setup("/list?q=web");
    await act(async () => { await router.navigate("/list?q=api"); });
    expect(screen.getByLabelText("filter")).toHaveValue("api");
    await act(async () => { await router.navigate(-1); });
    expect(screen.getByLabelText("filter")).toHaveValue("web");
  });
});
