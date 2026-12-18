// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// public/theme-boot.js runs in <head> before the page paints: in the dark
// theme the page started light until the app's scripts arrived.
import { afterEach, describe, expect, it, vi } from "vitest";

import code from "../../../public/theme-boot.js?raw";

/** Runs the script as the page loads it from src, with the OS in osTheme; demo: the demo build's tag. */
function boot(src: string, osTheme: "dark" | "light", search = "", demo = false) {
  vi.spyOn(document, "currentScript", "get").mockReturnValue({ src, hasAttribute: (name: string) => demo && name === "data-demo" } as HTMLScriptElement);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(prefers-color-scheme: dark)" && osTheme === "dark" }));
  window.history.replaceState(null, "", `/${search}`);
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- runs the page's own script, as the browser does
  new Function(code)();
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

const save = (key: string, theme: string) => localStorage.setItem(key, JSON.stringify({ state: { theme }, version: 1 }));

describe("theme-boot.js", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.documentElement.classList.remove("dark");
    document.documentElement.removeAttribute("data-boot-theme");
    sessionStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("follows the OS for System", () => {
    expect(boot("http://localhost/theme-boot.js", "dark")).toBe("dark");
    expect(document.documentElement.getAttribute("data-boot-theme")).toBe("dark");
    expect(boot("http://localhost/theme-boot.js", "light")).toBe("light");
  });

  it("takes the theme picked in this browser, and ?theme= over it", () => {
    save("kubeglass-store", "dark");
    expect(boot("http://localhost/theme-boot.js", "light")).toBe("dark");
    save("kubeglass-store", "light");
    expect(boot("http://localhost/theme-boot.js", "dark")).toBe("light");
    expect(boot("http://localhost/theme-boot.js", "light", "?theme=dark")).toBe("dark");
  });

  it("reads the key app-storage uses under a base path and in the demo", () => {
    save("kubeglass@/kubeglass:kubeglass-store", "dark");
    expect(boot("https://tools.example.com/kubeglass/theme-boot.js", "light")).toBe("dark");
    sessionStorage.setItem("kubeglass@/kubeglass:kubeglass-demo", "1");
    expect(boot("https://tools.example.com/kubeglass/theme-boot.js", "light")).toBe("light");
    save("kubeglass@/kubeglass:kubeglass-demo:kubeglass-store", "dark");
    expect(boot("https://tools.example.com/kubeglass/theme-boot.js", "light")).toBe("dark");
  });

  // The demo build is in the demo for good (VITE_DEMO_MODE), with no session
  // flag, so Light picked there started dark on a dark OS.
  it("reads the demo's key in the demo build, which marks its tag", () => {
    save("kubeglass@/demo:kubeglass-demo:kubeglass-store", "light");
    save("kubeglass@/demo:kubeglass-store", "dark");
    expect(boot("https://kubeglass.com/demo/theme-boot.js", "dark", "", true)).toBe("light");
    expect(boot("https://kubeglass.com/demo/theme-boot.js", "light")).toBe("dark");
  });

  it("leaves a damaged value to the app", () => {
    localStorage.setItem("kubeglass-store", "{not json");
    expect(() => boot("http://localhost/theme-boot.js", "dark")).not.toThrow();
    expect(document.documentElement.hasAttribute("data-boot-theme")).toBe(false);
  });
});
