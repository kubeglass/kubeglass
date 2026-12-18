// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// ?theme= (for embeds) was applied a render after the store's own theme, so
// a page opened with ?theme=dark on a light OS went dark, light and dark.
import { afterEach, describe, expect, it, vi } from "vitest";

const DARK = new Set(["dark"]);

describe("?theme= at start", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
    document.documentElement.classList.remove("dark");
  });

  async function start(search: string, stored?: string) {
    window.history.replaceState(null, "", `/${search}`);
    if (stored) localStorage.setItem("kubeglass-store", JSON.stringify({ state: { theme: stored }, version: 1 }));
    const toggles: boolean[] = [];
    const toggle = DOMTokenList.prototype.toggle;
    vi.spyOn(DOMTokenList.prototype, "toggle").mockImplementation(function (this: DOMTokenList, token: string, force?: boolean) {
      if (DARK.has(token)) toggles.push(!!force);
      return toggle.call(this, token, force);
    });
    vi.resetModules();
    const { themeFromAddress } = await import("@/stores/appStore");
    return { toggles, themeFromAddress };
  }

  it("is the theme from the store's first paint on", async () => {
    const { toggles } = await start("?theme=dark");
    expect(toggles.length).toBeGreaterThan(0);
    expect(toggles.every(Boolean)).toBe(true);
  });

  it("goes over the theme picked in this browser", async () => {
    const { toggles } = await start("?theme=light", "dark");
    expect(toggles.some(Boolean)).toBe(false);
  });

  it("is read as theme-boot.js reads it", async () => {
    const { themeFromAddress } = await start("?theme=dark");
    expect(themeFromAddress("?theme=light")).toBe("light");
    expect(themeFromAddress("?theme=blue")).toBeUndefined();
    expect(themeFromAddress("")).toBeUndefined();
  });
});
