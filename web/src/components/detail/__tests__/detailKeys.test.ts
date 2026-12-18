// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { KEY_HINTS } from "../detailKeys";

describe("KEY_HINTS", () => {
  it("writes keys as this computer does, with no Mac symbols off a Mac", () => {
    // The tests run off a Mac.
    expect(KEY_HINTS.F).toEqual({ label: "Shift+F", aria: "Shift+F" });
    expect(KEY_HINTS["ctrl+d"]).toEqual({ label: "Ctrl+D", aria: "Control+D" });
    expect(KEY_HINTS.up.label).toBe("Esc");
    expect(KEY_HINTS.l).toEqual({ label: "l", aria: "L" });
    expect(Object.values(KEY_HINTS).filter((h) => /[⌘⌃⇧⌥]/.test(h.label))).toEqual([]);
  });
});

// Roll back had no key: 46 Tabs from the page's top. u, as kubectl rollout undo; k9s's Deployment view leaves u free.
describe("detailKeyOf", () => {
  it("takes u for a roll back", async () => {
    const { detailKeyOf } = await import("../detailKeys");
    expect(detailKeyOf(new KeyboardEvent("keydown", { key: "u" }))).toBe("u");
    expect(KEY_HINTS.u).toEqual({ label: "u", aria: "U" });
  });
});
