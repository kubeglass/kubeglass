// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { placeTooltip } from "../tooltipPlace";

const window1440 = { top: 0, left: 0, right: 1440, bottom: 900 };
const phone = { top: 0, left: 0, right: 390, bottom: 844 };
/** A 32 by 32 button with its top left corner at (left, top). */
const button = (left: number, top: number) => ({ left, top, right: left + 32, bottom: top + 32 });
const small = { width: 80, height: 28 };

describe("placeTooltip", () => {
  it("goes where it was asked for when it fits, centered on its trigger and touching it", () => {
    // The box above ends at the button's top: 28 for the bubble and 6 for the gap.
    expect(placeTooltip(button(500, 100), small, window1440, "top")).toEqual({ side: "top", top: 66, left: 476 });
    expect(placeTooltip(button(500, 100), small, window1440, "bottom")).toEqual({ side: "bottom", top: 132, left: 476 });
    expect(placeTooltip(button(500, 100), small, window1440, "left")).toEqual({ side: "left", top: 102, left: 414 });
    expect(placeTooltip(button(500, 100), small, window1440, "right")).toEqual({ side: "right", top: 102, left: 532 });
    expect(placeTooltip(button(500, 100), small, window1440, "bottom-end")).toEqual({ side: "bottom-end", top: 132, left: 452 });
  });

  it("goes below when there isn't room above, and above when there isn't room below", () => {
    expect(placeTooltip(button(500, 10), small, window1440, "top")).toEqual({ side: "bottom", top: 42, left: 476 });
    expect(placeTooltip(button(500, 860), small, window1440, "bottom")).toEqual({ side: "top", top: 826, left: 476 });
    expect(placeTooltip(button(500, 860), small, window1440, "bottom-end")).toEqual({ side: "top-end", top: 826, left: 452 });
  });

  it("measures the room in the area it is given", () => {
    const belowTheTopBar = { top: 48, left: 240, right: 1440, bottom: 900 };
    expect(placeTooltip(button(500, 60), small, belowTheTopBar, "top").side).toBe("bottom");
  });

  it("moves in from the edge it would pass, to 8 px from it", () => {
    // Centered on a button 4 px from the left, a 200 px bubble would start at -80.
    expect(placeTooltip(button(4, 300), { width: 200, height: 28 }, window1440, "top")).toEqual({ side: "top", top: 266, left: 8 });
    expect(placeTooltip(button(1404, 300), { width: 200, height: 28 }, window1440, "bottom")).toEqual({ side: "bottom", top: 332, left: 1232 });
    // Its right edge on the button's, a bubble below a button at the left moves right.
    expect(placeTooltip(button(10, 300), { width: 200, height: 28 }, window1440, "bottom-end")).toEqual({ side: "bottom-end", top: 332, left: 8 });
    // Beside its button, it moves down.
    expect(placeTooltip(button(500, 2), { width: 80, height: 60 }, window1440, "right")).toEqual({ side: "right", top: 8, left: 532 });
  });

  it("goes to the other side when there isn't room beside it, and below when there is room on neither side", () => {
    expect(placeTooltip(button(1300, 300), { width: 200, height: 28 }, window1440, "right")).toEqual({ side: "left", top: 302, left: 1094 });
    expect(placeTooltip(button(4, 300), { width: 200, height: 28 }, window1440, "left")).toEqual({ side: "right", top: 302, left: 36 });
    // The back button on a phone: no room beside it for a wide bubble, so below it.
    expect(placeTooltip(button(12, 60), { width: 360, height: 48 }, phone, "right")).toEqual({ side: "bottom", top: 92, left: 8 });
  });

  it("starts a bubble wider than its area at the area's start", () => {
    expect(placeTooltip(button(80, 300), { width: 300, height: 28 }, { top: 0, left: 0, right: 200, bottom: 900 }, "top").left).toBe(8);
  });
});
