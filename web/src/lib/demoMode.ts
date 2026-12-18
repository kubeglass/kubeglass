// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { baseScoped } from "@/lib/base-path";

/** The sessionStorage key that keeps a tab in the demo. */
export const DEMO_SESSION_KEY = baseScoped("kubeglass-demo");

function readStoredDemoMode(): boolean {
  if (typeof window === "undefined") return false;

  try {
    return window.sessionStorage.getItem(DEMO_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

let demoMode = import.meta.env.VITE_DEMO_MODE === "true" || readStoredDemoMode();

export function isDemoMode(): boolean {
  return demoMode;
}

export function setDemoMode(enabled: boolean): void {
  demoMode = enabled;
}

/**
 * True when the page came from a live KubeGlass server (it adds
 * `<meta name="kubeglass-mode" content="live">`), as opposed to the demo or
 * setup server. Lets startup skip the demo-config request.
 */
export function servedByLiveServer(): boolean {
  return typeof document !== "undefined" &&
    document.querySelector('meta[name="kubeglass-mode"]')?.getAttribute("content") === "live";
}
