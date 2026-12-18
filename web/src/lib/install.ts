// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Installing KubeGlass as an app with its own window. Chrome and Edge offer
 * it once the page qualifies (the web app manifest); this keeps their offer
 * so Settings can show an Install button. Nothing else changes until the
 * user installs it.
 */
import { useSyncExternalStore } from "react";

interface InstallPrompt extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let offer: InstallPrompt | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    offer = e as InstallPrompt;
    notify();
  });
  window.addEventListener("appinstalled", () => {
    offer = null;
    notify();
  });
}

/** Whether KubeGlass is running in its own window already. */
export function runsAsApp(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(display-mode: standalone)").matches;
}

/** Whether the browser offers to install KubeGlass right now. */
export function useInstallOffer(): boolean {
  return useSyncExternalStore((cb) => { listeners.add(cb); return () => listeners.delete(cb); }, () => offer !== null, () => false);
}

/** Asks the browser to install KubeGlass. */
export async function install(): Promise<void> {
  const o = offer;
  if (!o) return;
  await o.prompt();
  await o.userChoice;
  offer = null;
  notify();
}
