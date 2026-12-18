// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { type ComponentType, createElement, lazy, useState } from "react";

export interface LazyPage<P extends object = object> {
  /** Starts loading the page's code, or returns the load already under way. */
  load: () => Promise<{ default: ComponentType<P> }>;
  /** Renders the page; it suspends only while the code is still loading. */
  Page: ComponentType<P>;
}

/**
 * A page whose code loads on demand, like React.lazy. Unlike React.lazy, a
 * page whose code has already loaded (see load) renders at once instead of
 * suspending first, which would show the loading state and hold the page
 * back for React's 300 ms minimum fallback time.
 *
 * For a named export, give the props type: lazyPage<object>(() =>
 * import("./X").then((m) => ({ default: m.X }))).
 */
export function lazyPage<P extends object>(importer: () => Promise<{ default: ComponentType<P> }>): LazyPage<P> {
  let loaded: ComponentType<P> | undefined;
  let pending: Promise<{ default: ComponentType<P> }> | undefined;
  const load = () => {
    pending ??= importer().then(
      (mod) => {
        loaded = mod.default;
        return mod;
      },
      (err: unknown) => {
        // Let a later call try again.
        pending = undefined;
        throw err;
      },
    );
    return pending;
  };
  const Lazy = lazy(load);
  function Page(props: P) {
    // Chosen once per mount: switching from Lazy to the loaded component
    // later would remount the page and lose its state.
    const [Component] = useState<ComponentType<P>>(() => loaded ?? Lazy);
    return createElement(Component, props);
  }
  return { load, Page };
}
