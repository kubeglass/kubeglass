// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it } from "vitest";

import { detailKeyOf } from "../detailKeys";

afterEach(() => {
  document.body.innerHTML = "";
});

const press = (key: string) => new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });

describe("detailKeyOf over a view that covers the page", () => {
  it("leaves the page's keys alone while the log viewer's full screen or a maximized shell is up", () => {
    const view = document.createElement("div");
    view.setAttribute("data-covers-page", "");
    view.getClientRects = () => [{}] as unknown as DOMRectList;
    document.body.appendChild(view);
    expect(detailKeyOf(press("Escape"))).toBeUndefined();
    expect(detailKeyOf(press("l"))).toBeUndefined();
    view.remove();
    expect(detailKeyOf(press("Escape"))).toBe("up");
  });
});
