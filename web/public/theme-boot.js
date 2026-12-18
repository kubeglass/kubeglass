// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/* global document, localStorage, location, matchMedia, sessionStorage, URL, URLSearchParams */

// Puts the page in the dark theme before it first paints, where the app
// will once its scripts arrive (stores/appStore applyTheme, App's ?theme=):
// the theme picked in this browser, or the OS's for System. A file of its
// own, since the Content-Security-Policy allows no inline script. It reads
// the store's key as lib/app-storage names it: under a base path, and in
// the demo, with their prefixes. The demo build (VITE_DEMO_MODE) marks
// this script's tag with data-demo (vite.config.ts); elsewhere the tab's
// session says whether it is in the demo.
(() => {
  try {
    const script = document.currentScript;
    const base = new URL(script.src).pathname.replace(/\/theme-boot\.js$/, "");
    const scoped = (key) => (base ? `kubeglass@${base}:${key}` : key);
    const demo = script.hasAttribute("data-demo") || sessionStorage.getItem(scoped("kubeglass-demo")) === "1";
    const saved = JSON.parse(localStorage.getItem(scoped(`${demo ? "kubeglass-demo:" : ""}kubeglass-store`)) || "{}");
    const asked = new URLSearchParams(location.search).get("theme");
    const theme = asked === "dark" || asked === "light" ? asked : saved?.state?.theme;
    const dark = theme === "dark" || (theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.setAttribute("data-boot-theme", dark ? "dark" : "light");
  } catch {
    // Storage blocked or a damaged value: the app sets the theme as it starts.
  }
})();
