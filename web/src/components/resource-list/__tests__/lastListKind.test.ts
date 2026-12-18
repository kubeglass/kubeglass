// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * After a delete from an object's page, the list opened with whatever filter
 * it last had: deleting db-1, opened from its StatefulSet, showed the Pods
 * list filtered by an older "web", without db-1 or the pod that replaces it.
 */
import { beforeEach, describe, expect, it } from "vitest";

import type { Row } from "@/kinds/types";

import { isListEntry, listAfterGonePath, listArrivalOf, listReturnPath, rememberListSearch } from "../lastListKind";

const pod = (name: string, labels: Record<string, string> = {}): Row =>
  ({ obj: { metadata: { name, namespace: "shop", labels } }, summary: { tone: "ok", state: "Running" } }) as unknown as Row;

describe("the list after its object is gone", () => {
  beforeEach(() => sessionStorage.clear());

  it("drops a filter that wouldn't show the object, and keeps the sort", () => {
    rememberListSearch("pods", { q: "web", sort: "age", problems: "1" });
    expect(listAfterGonePath("pods", "/resources/pods", pod("db-1"))).toBe("/resources/pods?sort=age");
    // Esc still goes back to the list as it was.
    expect(listReturnPath("pods", "/resources/pods")).toBe("/resources/pods?q=web&sort=age&problems=1");
  });

  it("keeps a filter that shows the object, but not problems only, which would hide a replacement that is fine", () => {
    rememberListSearch("pods", { q: "web", problems: "1" });
    expect(listAfterGonePath("pods", "/resources/pods", pod("web-1"))).toBe("/resources/pods?q=web");
    rememberListSearch("pods", { q: "app=db" });
    expect(listAfterGonePath("pods", "/resources/pods", pod("db-1", { app: "db" }))).toBe("/resources/pods?q=app%3Ddb");
    rememberListSearch("pods", { q: "-l app in (db)" });
    expect(listAfterGonePath("pods", "/resources/pods", pod("db-1", { app: "db" }))).toBe("/resources/pods?q=-l+app+in+%28db%29");
    expect(listAfterGonePath("pods", "/resources/pods", pod("web-1", { app: "web" }))).toBe("/resources/pods");
  });

  it("opens the list as it is without anything remembered", () => {
    expect(listAfterGonePath("configmaps", "/resources/configmaps", pod("stuck"))).toBe("/resources/configmaps");
    expect(listAfterGonePath("configmaps", "/resources/configmaps", undefined)).toBe("/resources/configmaps");
  });
});

// Esc on an object's page goes back to the list it came from only when that
// entry is the list Esc would open: the same path and kept parameters.
describe("the list entry an object was opened from", () => {
  it("is the list with the same path, filter, sort, problems-only switch and fold", () => {
    expect(isListEntry({ pathname: "/resources/pods", search: "?q=web&sort=age" }, "/resources/pods?q=web&sort=age")).toBe(true);
    expect(isListEntry({ pathname: "/resources/pods", search: "" }, "/resources/pods")).toBe(true);
    // Its other parameters (a namespace in the address, its order) don't matter.
    expect(isListEntry({ pathname: "/resources/pods/", search: "?ns=shop&sort=age&q=web" }, "/resources/pods?q=web&sort=age")).toBe(true);
  });

  it("isn't another list, the same list filtered otherwise, or an unknown entry", () => {
    expect(isListEntry({ pathname: "/resources/deployments", search: "" }, "/resources/pods")).toBe(false);
    expect(isListEntry({ pathname: "/resources/pods", search: "?q=db" }, "/resources/pods?q=web")).toBe(false);
    expect(isListEntry({ pathname: "/resources/pods", search: "?problems=1" }, "/resources/pods")).toBe(false);
    expect(isListEntry({ pathname: "/resources/pods/shop/web-1", search: "" }, "/resources/pods")).toBe(false);
    expect(isListEntry(undefined, "/resources/pods")).toBe(false);
  });

  it("reads the object Esc brings to a list, and nothing else", () => {
    expect(listArrivalOf({ cursorOn: { namespace: "shop", name: "web-1" } })).toEqual({ namespace: "shop", name: "web-1" });
    expect(listArrivalOf({ cursorOn: { namespace: "", name: "node-1" } })).toEqual({ namespace: "", name: "node-1" });
    for (const state of [undefined, null, "x", {}, { cursorOn: { name: 3 } }, { cursorOn: { name: "a" } }]) expect(listArrivalOf(state)).toBeUndefined();
  });
});
