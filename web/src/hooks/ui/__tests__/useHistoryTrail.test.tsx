// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Esc on an object's page opened its list as a new page, at its top with no
 * cursor: the app didn't know the list was the entry before. The trail
 * records where each entry came from.
 */
import { act, render } from "@testing-library/react";
import { StrictMode } from "react";
import { createMemoryRouter, NavigationType, RouterProvider } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";

import { previousEntry, recordEntry, resetHistoryTrail, useHistoryTrail } from "../useHistoryTrail";

describe("the history trail", () => {
  beforeEach(() => resetHistoryTrail());

  it("knows the entry a push came from, and a replace takes its entry's place", () => {
    recordEntry("a", "/resources/pods", "", NavigationType.Pop);
    expect(previousEntry()).toBeUndefined();
    recordEntry("b", "/resources/pods/shop/web-1", "", NavigationType.Push);
    expect(previousEntry()).toMatchObject({ pathname: "/resources/pods", search: "" });
    // A tab of the object's page replaces its entry: it still came from the list.
    recordEntry("c", "/resources/pods/shop/web-1", "?tab=logs", NavigationType.Replace);
    expect(previousEntry()).toMatchObject({ pathname: "/resources/pods" });
    recordEntry("d", "/resources/deployments", "", NavigationType.Push);
    expect(previousEntry()).toMatchObject({ pathname: "/resources/pods/shop/web-1", search: "?tab=logs" });
  });

  it("follows Back and Forward to entries it saw, and knows nothing before an entry it didn't", () => {
    recordEntry("a", "/resources/pods", "?q=web", NavigationType.Pop);
    recordEntry("b", "/resources/pods/shop/web-1", "", NavigationType.Push);
    recordEntry("a", "/resources/pods", "?q=web", NavigationType.Pop);
    expect(previousEntry()).toBeUndefined();
    recordEntry("b", "/resources/pods/shop/web-1", "", NavigationType.Pop);
    expect(previousEntry()).toMatchObject({ pathname: "/resources/pods", search: "?q=web" });
    // After a reload, Back lands on an entry from before it.
    recordEntry("z", "/settings", "", NavigationType.Pop);
    expect(previousEntry()).toBeUndefined();
  });

  it("doesn't make an entry come from itself when strict mode runs its effect twice", () => {
    function Recorder() {
      useHistoryTrail();
      return null;
    }
    const router = createMemoryRouter([{ path: "*", element: <Recorder /> }], { initialEntries: ["/resources/pods"] });
    render(<StrictMode><RouterProvider router={router} /></StrictMode>);
    act(() => void router.navigate("/resources/pods/shop/web-1"));
    expect(previousEntry()).toMatchObject({ pathname: "/resources/pods" });
    act(() => void router.navigate(-1));
    expect(previousEntry()).toBeUndefined();
  });
});
