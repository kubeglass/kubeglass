// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { type RefObject, useLayoutEffect, useRef } from "react";

/**
 * A ref that always holds the latest `value`, for reading from event handlers,
 * timers, and subscriptions without adding `value` to their dependencies.
 * The ref is updated in a layout effect because refs must not be written
 * during render.
 */
export function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}
