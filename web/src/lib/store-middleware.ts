// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Zustand middleware helpers - devtools integration and performance logging. */
import type { StateCreator, StoreMutatorIdentifier } from "zustand";
import { devtools } from "zustand/middleware";

/** Conditionally wrap a Zustand state creator with `devtools` middleware. */
export function devtoolsInDev<
  T,
  Mps extends [StoreMutatorIdentifier, unknown][] = [],
  Mcs extends [StoreMutatorIdentifier, unknown][] = [],
>(creator: StateCreator<T, Mps, Mcs>, opts?: { name?: string }): StateCreator<T, Mps, Mcs> {
  if (import.meta.env.DEV) {
    return devtools(creator as StateCreator<T, [], []>, opts) as unknown as StateCreator<T, Mps, Mcs>;
  }
  return creator;
}
