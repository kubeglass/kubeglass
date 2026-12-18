// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Route changes ask before they drop unsaved work: a navigate() (the
 * palette, the go-to keys, an extension's hotkey) and the browser's Back
 * and Forward went without asking, as the app's router had no blocker.
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, type Path, RouterProvider, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { confirm } = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirm }));

import { leaveThen, leaveWithoutAsking, type PageGuard, setLeaveGuard } from "@/lib/leave-guard";

import { useLeaveBlocker } from "../useLeaveBlocker";

function App() {
  useLeaveBlocker();
  const { pathname, search } = useLocation();
  return <p>at {pathname}{search}</p>;
}

/** The object's page /objects/app, as ResourceDetailPage says where an address is on it. */
const placeOf = (to: Path) => {
  if (to.pathname !== "/objects/app") return undefined;
  const q = new URLSearchParams(to.search);
  return { tab: q.get("tab") ?? "overview", view: q.get("view") ?? "" };
};
const discarded = vi.fn();
const edits: PageGuard = {
  page: "p1", tab: "yaml", views: ["", "edit"], placeOf, onDiscard: discarded,
  ask: { title: "Discard your YAML edits?", description: "", confirmLabel: "Discard edits", cancelLabel: "Keep editing" },
};

function renderAt(entries: string[], index = entries.length - 1) {
  const router = createMemoryRouter([{ path: "*", element: <App /> }], { initialEntries: entries, initialIndex: index });
  render(<RouterProvider router={router} />);
  setLeaveGuard("edits", edits);
  return router;
}
const where = (router: ReturnType<typeof renderAt>) => router.state.location.pathname + router.state.location.search;
const unblocked = (router: ReturnType<typeof renderAt>) => [...router.state.blockers.values()].every((b) => b.state === "unblocked");

beforeEach(() => {
  confirm.mockReset();
  discarded.mockReset();
});
afterEach(() => setLeaveGuard("edits", null));

describe("useLeaveBlocker", () => {
  it("asks before a navigate() drops the edits, stays when told to keep them, and goes once they are let go", async () => {
    const router = renderAt(["/objects/app?tab=yaml"]);
    confirm.mockResolvedValueOnce(false);
    await act(() => router.navigate("/objects/other"));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Discard your YAML edits?", variant: "warning" }));
    await waitFor(() => expect(unblocked(router)).toBe(true));
    expect(where(router)).toBe("/objects/app?tab=yaml");
    expect(discarded).not.toHaveBeenCalled();

    confirm.mockResolvedValueOnce(true);
    await act(() => router.navigate("/objects/other"));
    await waitFor(() => expect(where(router)).toBe("/objects/other"));
    expect(discarded).toHaveBeenCalledTimes(1);
    expect(screen.getByText("at /objects/other")).toBeInTheDocument();
  });

  it("asks before Back and Forward, and keeps the address when told to stay", async () => {
    const router = renderAt(["/objects", "/objects/app?tab=yaml", "/objects/next"], 1);
    confirm.mockResolvedValue(false);
    await act(() => router.navigate(-1));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await act(() => router.navigate(1));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(where(router)).toBe("/objects/app?tab=yaml");

    confirm.mockResolvedValue(true);
    await act(() => router.navigate(-1));
    await waitFor(() => expect(where(router)).toBe("/objects"));
    expect(confirm).toHaveBeenCalledTimes(3);
  });

  it("lets the page's guard decide about another tab or view of the same page", async () => {
    const router = renderAt(["/objects/app?tab=yaml"]);
    await act(() => router.navigate("/objects/app?tab=yaml&view=edit"));
    expect(where(router)).toBe("/objects/app?tab=yaml&view=edit");
    expect(confirm).not.toHaveBeenCalled();

    confirm.mockResolvedValue(false);
    await act(() => router.navigate("/objects/app?tab=events"));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(where(router)).toBe("/objects/app?tab=yaml&view=edit");
  });

  it("doesn't ask again about a way out the user has answered for, or one with nothing left to lose", async () => {
    const router = renderAt(["/objects/app?tab=yaml"]);
    confirm.mockResolvedValue(true);
    leaveThen(() => void router.navigate("/objects/app?tab=events"), { page: "p1", to: { tab: "events" } });
    await waitFor(() => expect(where(router)).toBe("/objects/app?tab=events"));
    expect(confirm).toHaveBeenCalledTimes(1);

    // After a delete, say.
    leaveWithoutAsking(() => void router.navigate("/objects"));
    await waitFor(() => expect(where(router)).toBe("/objects"));
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("asks once while its question is open, and goes only where the answer was about", async () => {
    const router = renderAt(["/objects", "/objects/app?tab=yaml"]);
    let answer: (ok: boolean) => void = () => {};
    confirm.mockImplementation(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    await act(() => router.navigate(-1));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    // Back again while the question is open.
    await act(() => router.navigate(-1));
    await act(async () => answer(true));
    await waitFor(() => expect(where(router)).toBe("/objects"));
    expect(confirm).toHaveBeenCalledTimes(1);

    // A way out to another address meanwhile stays where it was.
    setLeaveGuard("edits", { ...edits, placeOf: () => undefined });
    await act(() => router.navigate("/objects/a"));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    await act(() => router.navigate("/objects/b"));
    await act(async () => answer(true));
    await waitFor(() => expect(unblocked(router)).toBe(true));
    expect(where(router)).toBe("/objects");
  });
});
