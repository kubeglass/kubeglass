// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A signal that aborts as soon as any of signals does, for that one's
 * reason. AbortSignal.any where the browser has it (Chrome 116, Safari
 * 17.4, Firefox 124); elsewhere, such as Safari 16.4 to 17.3, which the
 * app supports, a controller that follows them.
 */
export function anySignal(signals: readonly AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any([...signals]);
  const controller = new AbortController();
  const done = signals.find((s) => s.aborted);
  if (done) {
    controller.abort(done.reason);
    return controller.signal;
  }
  const onAbort = (e: Event) => {
    for (const s of signals) s.removeEventListener("abort", onAbort);
    controller.abort((e.target as AbortSignal).reason);
  };
  for (const s of signals) s.addEventListener("abort", onAbort);
  return controller.signal;
}
