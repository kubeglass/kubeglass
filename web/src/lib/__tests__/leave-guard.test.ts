// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it, vi } from "vitest";

const { confirm } = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirm }));

import { confirmLeave, keeps, leaveLosses, leaveThen, leaveWithoutAsking, type PageGuard, routeChangeAsks, routeLosses, setLeaveGuard } from "@/lib/leave-guard";

const ask = (title: string) => ({ title, description: "", confirmLabel: "Discard", cancelLabel: "Keep" });
const yaml = (page: string, onDiscard?: () => void): PageGuard => ({ page, tab: "yaml", views: ["", "edit"], ask: ask(`yaml on ${page}`), onDiscard });
const files: PageGuard = { page: "p1", tab: "shell", views: ["files"], part: "app", ask: ask("files on p1") };

afterEach(() => {
  for (const id of ["a", "b", "c"]) setLeaveGuard(id, null);
  confirm.mockReset();
});

describe("leave guards", () => {
  it("keeps the YAML editor's edits on its own views, and a container's transfers on its Files view", () => {
    expect(keeps(yaml("p1"), { tab: "yaml" })).toBe(true);
    expect(keeps(yaml("p1"), { tab: "yaml", view: "edit" })).toBe(true);
    expect(keeps(yaml("p1"), { tab: "yaml", view: "describe" })).toBe(false);
    expect(keeps(yaml("p1"), { tab: "overview" })).toBe(false);
    expect(keeps(files, { tab: "shell", view: "files", part: "app" })).toBe(true);
    expect(keeps(files, { tab: "shell", view: "files", part: "sidecar" })).toBe(false);
    expect(keeps(files, { tab: "shell" })).toBe(false);
    expect(keeps(files, undefined)).toBe(false);
  });

  it("names what each page would lose, and everything for the app as a whole", () => {
    setLeaveGuard("a", yaml("p1"));
    setLeaveGuard("b", files);
    setLeaveGuard("c", yaml("p2"));
    expect(leaveLosses("p1", { tab: "yaml" }).map((g) => g.ask.title)).toEqual(["files on p1"]);
    expect(leaveLosses("p1").map((g) => g.ask.title)).toEqual(["yaml on p1", "files on p1"]);
    expect(leaveLosses().map((g) => g.ask.title)).toEqual(["yaml on p1", "files on p1", "yaml on p2"]);
    setLeaveGuard("a", null);
    expect(leaveLosses("p1").map((g) => g.ask.title)).toEqual(["files on p1"]);
  });

  it("names what a route change would lose: each page says where the address is on it, and without a say it loses everything", () => {
    const tabOf = (to: { pathname: string; search: string }) => (to.pathname === "/p1" ? { tab: new URLSearchParams(to.search).get("tab") ?? "overview" } : undefined);
    setLeaveGuard("a", { ...yaml("p1"), placeOf: tabOf });
    setLeaveGuard("b", { ...files, placeOf: tabOf });
    setLeaveGuard("c", yaml("p2"));
    const to = (path: string) => ({ pathname: path.split("?")[0]!, search: path.includes("?") ? `?${path.split("?")[1]}` : "", hash: "" });
    expect(routeLosses(to("/p1?tab=yaml")).map((g) => g.ask.title)).toEqual(["files on p1", "yaml on p2"]);
    expect(routeLosses(to("/elsewhere")).map((g) => g.ask.title)).toEqual(["yaml on p1", "files on p1", "yaml on p2"]);
    setLeaveGuard("b", null);
    setLeaveGuard("c", null);
    expect(routeChangeAsks(to("/p1?tab=yaml"))).toBe(false);
    expect(routeChangeAsks(to("/p1?tab=events"))).toBe(true);
    // A way out the user has answered for asks no more, while it runs.
    let asked: boolean | undefined;
    leaveWithoutAsking(() => { asked = routeChangeAsks(to("/p1?tab=events")); });
    expect(asked).toBe(false);
    expect(routeChangeAsks(to("/p1?tab=events"))).toBe(true);
  });

  it("asks about each in turn, lets go of what the user lets go, and stops at the first they keep", async () => {
    const dropped = vi.fn();
    setLeaveGuard("a", yaml("p1", dropped));
    setLeaveGuard("b", files);
    confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await confirmLeave()).toBe(false);
    expect(confirm.mock.calls.map(([o]) => (o as { title: string }).title)).toEqual(["yaml on p1", "files on p1"]);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ variant: "warning", confirmLabel: "Discard", cancelLabel: "Keep" }));
    expect(dropped).toHaveBeenCalledTimes(1);
  });

  it("goes at once when nothing would be lost, after the user lets it go otherwise, and stays when they keep it", async () => {
    const go = vi.fn();
    const stay = vi.fn();
    leaveThen(go, { stay });
    expect(go).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();

    setLeaveGuard("a", yaml("p1"));
    // Another view of the editor loses nothing.
    leaveThen(go, { page: "p1", to: { tab: "yaml", view: "edit" } });
    expect(go).toHaveBeenCalledTimes(2);

    confirm.mockResolvedValueOnce(false);
    leaveThen(go, { stay });
    await vi.waitFor(() => expect(stay).toHaveBeenCalledTimes(1));
    expect(go).toHaveBeenCalledTimes(2);

    confirm.mockResolvedValueOnce(true);
    leaveThen(go, { stay });
    await vi.waitFor(() => expect(go).toHaveBeenCalledTimes(3));
    expect(stay).toHaveBeenCalledTimes(1);
  });
});
