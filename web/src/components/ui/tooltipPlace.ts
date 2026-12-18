// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Where a tooltip's bubble goes in the window: on the side its caller
 * asked for when it fits there, else on the other side, and moved along
 * its edge so it stays inside the window.
 */

/** The side a caller asks for. bottom-end is below, its right edge on the trigger's. */
export type Placement = "top" | "bottom" | "bottom-end" | "left" | "right";
/** The side the bubble shows on: a placement, or bottom-end turned above. */
export type TooltipSide = Placement | "top-end";

export interface Box { top: number; right: number; bottom: number; left: number }
export interface TooltipPlace {
  side: TooltipSide;
  /**
   * Where the bubble's box goes in the window. The box includes the gap
   * to the trigger (its padding on that side), so it touches the trigger.
   */
  top: number;
  left: number;
}

/** Space between the bubble and its trigger: the box's padding on that side (pt-1.5 and so on). */
export const TOOLTIP_GAP = 6;
/** The least space between the bubble and the edge of the window. */
const EDGE = 8;

/** Where a bubble of size goes next to trigger, inside area, asked for on preferred. */
export function placeTooltip(trigger: Box, size: { width: number; height: number }, area: Box, preferred: Placement): TooltipPlace {
  const room = {
    top: trigger.top - area.top,
    bottom: area.bottom - trigger.bottom,
    left: trigger.left - area.left,
    right: area.right - trigger.right,
  };
  // Where it fits, or else where there is more room.
  const vertical = (want: "top" | "bottom"): "top" | "bottom" => {
    const other = want === "top" ? "bottom" : "top";
    return room[want] >= size.height + TOOLTIP_GAP + EDGE || room[want] >= room[other] ? want : other;
  };
  let side: TooltipSide;
  switch (preferred) {
    case "top":
    case "bottom":
      side = vertical(preferred);
      break;
    case "bottom-end":
      side = vertical("bottom") === "bottom" ? "bottom-end" : "top-end";
      break;
    case "left":
    case "right": {
      const other = preferred === "left" ? "right" : "left";
      const need = size.width + TOOLTIP_GAP + EDGE;
      // With room on neither side (a phone), below it, where the width is.
      side = room[preferred] >= need ? preferred : room[other] >= need ? other : vertical("bottom");
      break;
    }
  }

  const across = (start: number) => inside(start, size.width, area.left, area.right);
  const down = (start: number) => inside(start, size.height, area.top, area.bottom);
  const centerX = (trigger.left + trigger.right - size.width) / 2;
  const centerY = (trigger.top + trigger.bottom - size.height) / 2;
  switch (side) {
    case "top":
      return { side, top: trigger.top - TOOLTIP_GAP - size.height, left: across(centerX) };
    case "bottom":
      return { side, top: trigger.bottom, left: across(centerX) };
    case "top-end":
      return { side, top: trigger.top - TOOLTIP_GAP - size.height, left: across(trigger.right - size.width) };
    case "bottom-end":
      return { side, top: trigger.bottom, left: across(trigger.right - size.width) };
    case "left":
      return { side, top: down(centerY), left: trigger.left - TOOLTIP_GAP - size.width };
    case "right":
      return { side, top: down(centerY), left: trigger.right };
  }
}

/** Where something starting at start, length long, goes to lie between from and to; one too long starts at from. */
function inside(start: number, length: number, from: number, to: number): number {
  const first = from + EDGE;
  const last = to - EDGE - length;
  return Math.round(last < first ? first : Math.min(Math.max(start, first), last));
}
