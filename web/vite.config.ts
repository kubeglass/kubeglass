// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import type { ServerResponse } from "node:http";
import { fileURLToPath, URL } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { visualizer } from "rollup-plugin-visualizer";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

const backend = process.env.KUBEGLASS_DEV_BACKEND ?? "http://localhost:8090";

/** Return a JSON 502 instead of a proxy stack trace while the backend is starting. */
function backendUnavailable(_err: Error, _req: unknown, res: unknown) {
  const response = res as ServerResponse;
  if (typeof response.writeHead === "function" && !response.headersSent) {
    response.writeHead(502, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "backend unavailable" }));
  }
}

/**
 * Fontsource lists a .woff fallback after each .woff2 file. Every browser
 * KubeGlass supports reads woff2, so the fallbacks only add files to the
 * build (and to the Go binary).
 */
function woff2Only(): Plugin {
  return {
    name: "kubeglass-woff2-only",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes("@fontsource") || !id.endsWith(".css")) return null;
      return code.replace(/,\s*url\([^)]*\.woff\)\s*format\(["']woff["']\)/g, "");
    },
  };
}

/**
 * Preloads the given font files: Inter for text, JetBrains Mono for names.
 * Only the Latin subsets; other scripts load when a page has such text.
 * Without this the browser asks for a font only once text needs it, after
 * the app has rendered, and paints the text late or swaps it.
 */
function preloadFonts(files: string[]): Plugin {
  let base = "/";
  return {
    name: "kubeglass-preload-fonts",
    apply: "build",
    configResolved(config) {
      base = config.base;
    },
    transformIndexHtml: {
      order: "post",
      handler(_html, ctx) {
        const assets = Object.keys(ctx.bundle ?? {}).filter((name) => name.endsWith(".woff2") && files.some((f) => name.includes(`/${f}-`)));
        return assets.map((name) => ({
          tag: "link",
          attrs: { rel: "preload", as: "font", type: "font/woff2", href: `${base}${name}`, crossorigin: true },
          injectTo: "head" as const,
        }));
      },
    },
  };
}

/**
 * Marks public/theme-boot.js's tag with data-demo in the demo build
 * (VITE_DEMO_MODE), which is in the demo without the session flag the
 * script otherwise reads, so it reads the demo's stored theme.
 */
function demoThemeBoot(): Plugin {
  let demo = false;
  return {
    name: "kubeglass-demo-theme-boot",
    configResolved(config) {
      demo = config.env.VITE_DEMO_MODE === "true";
    },
    transformIndexHtml: {
      order: "pre",
      handler: (html) => (demo ? html.replace('<script src="/theme-boot.js">', '<script src="/theme-boot.js" data-demo>') : html),
    },
  };
}

export default defineConfig({
  plugins: [
    woff2Only(),
    demoThemeBoot(),
    // Every page's first screen uses all of these (checked with document.fonts).
    preloadFonts([
      "inter-latin-400-normal", "inter-latin-500-normal", "inter-latin-600-normal", "inter-latin-700-normal",
      "jetbrains-mono-latin-400-normal", "jetbrains-mono-latin-500-normal", "jetbrains-mono-latin-600-normal",
    ]),
    tailwindcss(),
    react(),
    process.env.ANALYZE === "true" && visualizer({ open: true, gzipSize: true, filename: "stats.html" }),
  ],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  experimental: {
    // Scripts and stylesheets name the files they load (lazy chunks, the
    // Monaco worker, fonts) relative to themselves, so one build works under
    // any path. index.html keeps root paths; the server puts its base path
    // in front of them (internal/frontend Index).
    renderBuiltUrl: (_filename, { hostType }) => (hostType === "html" ? undefined : { relative: true }),
  },
  server: {
    port: 3000,
    proxy: {
      "/api/": { target: backend, changeOrigin: true, configure: (proxy) => proxy.on("error", backendUnavailable) },
      // Sign-in, sign-out and the session (auth modes oidc and token).
      "/auth/": { target: backend, changeOrigin: true, configure: (proxy) => proxy.on("error", backendUnavailable) },
      "/ws": { target: backend.replace(/^http/, "ws"), ws: true, changeOrigin: true, configure: (proxy) => proxy.on("error", () => {}) },
      "/healthz": { target: backend, changeOrigin: true, configure: (proxy) => proxy.on("error", backendUnavailable) },
    },
  },
  build: {
    // The Go binary embeds this directory (see internal/frontend).
    outDir: "../internal/frontend/dist",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    // Monaco (core, YAML and the editing features, lib/monaco-editor.ts) is
    // ~3.3 MB and is only loaded on pages with an editor.
    chunkSizeWarningLimit: 3500,
    // The bundled packages' licenses, served at /third-party-licenses.txt and
    // put in release archives and the image.
    license: { fileName: "third-party-licenses.txt" },
    rolldownOptions: {
      // A module imported both lazily and statically is in the first bundle
      // anyway, so its lazy import loads nothing later. That fails the build,
      // except for ConfirmDialog, whose lazy import in
      // kinds/columns/workloadActions.tsx predates this check.
      onLog(level, log, defaultHandler) {
        if (log.code === "INEFFECTIVE_DYNAMIC_IMPORT" && !log.message.includes("src/components/dialogs/ConfirmDialog.tsx is dynamically imported")) {
          // defaultHandler("error", log) only prints it at this stage.
          throw new Error(log.message);
        }
        defaultHandler(level, log);
      },
      output: {
        // What the first screen needs is one file instead of ~70: over a
        // remote link each small file is a round trip. Icons shared by the
        // pages loaded later are one file too, not one per icon.
        codeSplitting: {
          groups: [
            { name: "app", tags: ["$initial"], priority: 2 },
            { name: "icons", test: /node_modules[\\/]lucide-react/, priority: 1 },
          ],
        },
      },
    },
  },
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
    // CSS imported with ?raw is its text (a test measures the theme's colors); other CSS is empty.
    css: { include: [/\.css\?raw$/] },
    mockReset: true,
    // A test that waits on the page (findBy and waitFor give up after 5 s,
    // test-setup.ts) gets room for a few waits on a busy machine.
    testTimeout: 20_000,
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "lcov"],
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/**/*.test.{ts,tsx}", "src/lib/demo-data/**", "src/lib/demo-data.ts"],
    },
  },
});
