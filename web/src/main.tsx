// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Application entry point. */
// First, so the current page's code downloads while the rest of the app loads.
import "./lib/preload-current-route";
// Before any store saves: a first visit has no What's new to see.
import "./lib/whats-new-first-visit";
// Self-hosted fonts. These only declare the faces; the browser downloads a
// file when text needs it. index.html preloads the Latin files the first
// screen uses (see preloadFonts in vite.config.ts), so the first paint has
// them and text doesn't change width when a weight arrives later.
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "./index.css";

import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import ReactDOM from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";

import { QUERY_RETRY, queryRetryDelay } from "@/hooks/kube-query/polling";
import { bootRedirect, initAuth } from "@/lib/auth";
import { routerBasename, withBase, withoutBase } from "@/lib/base-path";
import { reloadWhenCodeIsMissing } from "@/lib/chunk-reload";
import { MUTATION_DEFAULTS, QUERY_STALE_TIME } from "@/lib/constants";
import { appMutationCache } from "@/lib/mutation-errors";

import { appRoutes } from "./AppRoutes";
import { initDemoMode } from "./lib/api";
import { removeOldServiceWorkers } from "./lib/old-service-workers";
// Already evaluated by the side-effect import at the top.
import { currentRouteLoaded } from "./lib/preload-current-route";
import { useAppStore } from "./stores/appStore";

// Monaco setup is deferred - it imports ~5 MB of editor code.
// It will be initialized lazily when a Monaco component first mounts.
// See lib/monaco-setup.ts for the lazy initialization pattern.

// KubeGlass has no service worker: unregister any on its origin (lib/old-service-workers.ts).
void removeOldServiceWorkers("serviceWorker" in navigator ? navigator.serviceWorker : undefined).catch(() => undefined);

// Override TanStack Query's online/offline detection so that queries
// auto-pause when the backend is known-unreachable (health check failed).
// Without it, every query would keep failing, and logging, while no cluster
// or backend answers.
onlineManager.setEventListener((setOnline) => {
  // Seed with current store value.
  setOnline(useAppStore.getState().backendHealthy);
  // Subscribe to future changes - returns the unsubscribe function.
  return useAppStore.subscribe(
    (state) => { setOnline(state.backendHealthy); },
  );
});

// After an update a page's old code files are gone: reload once to get the new ones.
reloadWhenCodeIsMissing();

// Log unhandled promise rejections for debugging.
// Throttled: repeated network-level TypeErrors (e.g. "Failed to fetch")
// are batched so a disconnected backend doesn't flood the console.
let _lastUnhandledNetworkLog = 0;
window.addEventListener("unhandledrejection", (event) => {
  if (event.reason instanceof TypeError) {
    const now = Date.now();
    if (now - _lastUnhandledNetworkLog < 10_000) return;
    _lastUnhandledNetworkLog = now;
  }
  if (import.meta.env.DEV) console.error("Unhandled promise rejection:", event.reason);
});

/**
 * Shared React Query client with sensible defaults for a
 * Kubernetes dashboard: moderate stale time, periodic background
 * refetch, and limited retry count.
 */
const queryClient = new QueryClient({
  mutationCache: appMutationCache(),
  defaultOptions: {
    queries: {
      staleTime: QUERY_STALE_TIME,
      // Keep data for half an hour after a page stops using it, so going back
      // to a page shows it at once while it refreshes.
      gcTime: 30 * 60_000,
      networkMode: "online", // Pause fetches when onlineManager reports offline (backend unreachable)
      refetchOnWindowFocus: false, // Avoid thundering herd - all queries refetch on tab switch
      refetchOnMount: true, // Refresh stale data in the background when a page opens
      // Once, and not what a retry can't change, such as a 404 or a request that timed out.
      retry: QUERY_RETRY,
      // A 429 after the wait its Retry-After asks for.
      retryDelay: queryRetryDelay,
      structuralSharing: true, // Minimize re-renders via deep equality
    },
    mutations: MUTATION_DEFAULTS,
  },
});

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Root element #root not found in the document");
}

// Ask the server whether it runs in demo or setup mode; the app shell draws
// meanwhile and checks nothing until it knows (useHealthCheck waits for it),
// so a slow server shows "Connecting" rather than a blank page. Whether this
// browser is signed in is known before anything draws: someone signed out in
// oidc or token mode goes straight to the sign-in page, without a glimpse of
// the app shell or its "Connecting" cover. The server answers in
// milliseconds, and the check gives up after 2 s. The first render also
// waits for the current page's code, at most 400 ms, so it has the page and
// not a loading state.
void initDemoMode();
const signInRedirect = initAuth().then(() => bootRedirect(withoutBase(window.location.pathname), window.location.search));
void signInRedirect.then((redirect) => {
  if (redirect !== null) window.location.replace(withBase(redirect));
});
void Promise.all([signInRedirect, currentRouteLoaded]).then(([redirect]) => {
  if (redirect !== null) return;
  // A data router, so route changes can ask before they drop unsaved work (useLeaveBlocker).
  // Under the server's base path (/kubeglass/), or Vite's in the demo build (/demo/).
  const router = createBrowserRouter(appRoutes, { basename: routerBasename() });
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </React.StrictMode>,
  );
});
