// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { altKeySequence } from "../alt-keys";

const key = (k: string, mods: Partial<Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "isComposing">> = {}, type = "keydown") =>
  ({ type, key: k, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false, ...mods });

describe("altKeySequence", () => {
  it("is readline's backward-word and forward-word for Option+Left and Option+Right on a Mac", () => {
    expect(altKeySequence(key("ArrowLeft", { altKey: true }), true)).toBe("\x1bb");
    expect(altKeySequence(key("ArrowRight", { altKey: true }), true)).toBe("\x1bf");
  });

  it("leaves every other key to xterm, and Alt+arrows off a Mac, where terminals send ESC [1;3D", () => {
    expect(altKeySequence(key("ArrowLeft", { altKey: true }), false)).toBeUndefined();
    expect(altKeySequence(key("ArrowLeft", { altKey: true }, "keyup"), true)).toBeUndefined();
    expect(altKeySequence(key("ArrowUp", { altKey: true }), true)).toBeUndefined();
    expect(altKeySequence(key("ArrowLeft", { altKey: true, ctrlKey: true }), true)).toBeUndefined();
    expect(altKeySequence(key("ArrowLeft"), true)).toBeUndefined();
    expect(altKeySequence(key("l", { altKey: true }), true)).toBeUndefined();
    // An input method's composition keeps its keys.
    expect(altKeySequence(key("ArrowLeft", { altKey: true, isComposing: true }), true)).toBeUndefined();
  });
});
