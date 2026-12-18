// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Whether motion should be left out: Settings › Turn off animations
 * (data-a11y-motion on <html>, which also ends CSS transitions), or else the
 * OS's reduced motion. For motion CSS can't stop: a requestAnimationFrame
 * glide, or scrollIntoView with behavior "smooth".
 */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  if (document.documentElement.getAttribute("data-a11y-motion") === "reduce") return true;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}
