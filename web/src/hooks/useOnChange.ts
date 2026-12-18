// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useState } from "react";

/**
 * Calls `onChange` during render whenever `value` differs from the value seen
 * on the previous render (compared with Object.is).
 *
 * This is React's recommended way to reset or adjust state when an input
 * changes. Doing it in an effect instead renders once with stale state and
 * then again with the corrected state.
 * See https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes
 */
export function useOnChange<T>(value: T, onChange: (value: T) => void): void {
  const [previous, setPrevious] = useState(value);
  if (!Object.is(previous, value)) {
    setPrevious(value);
    onChange(value);
  }
}
