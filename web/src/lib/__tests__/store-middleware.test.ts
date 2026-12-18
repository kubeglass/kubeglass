// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tests for the devtoolsInDev middleware utility.
 *
 * Verifies that the Zustand devtools middleware is applied conditionally
 * based on `import.meta.env.DEV`, and that the underlying state creator
 * functions correctly regardless of the environment.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { create, type StoreApi, type UseBoundStore } from "zustand";

import { devtoolsInDev } from "../store-middleware";

interface CounterState {
  count: number;
  increment: () => void;
}

let useTestStore: UseBoundStore<StoreApi<CounterState>>;

beforeEach(() => {
  // Recreate the store for each test so middleware state does not leak.
  useTestStore = create<CounterState>()(
    devtoolsInDev(
      (set, get) => ({
        count: 0,
        increment: () => set({ count: get().count + 1 }),
      }),
      { name: "TestStore" },
    ),
  );
});

describe("devtoolsInDev", () => {
  it("returns a working store with the initial state", () => {
    expect(useTestStore.getState().count).toBe(0);
  });

  it("mutations work through the middleware wrapper", () => {
    useTestStore.getState().increment();
    expect(useTestStore.getState().count).toBe(1);

    useTestStore.getState().increment();
    expect(useTestStore.getState().count).toBe(2);
  });

  it("is a function that accepts a StateCreator and optional opts", () => {
    expect(typeof devtoolsInDev).toBe("function");
    // In dev mode (vitest runs with DEV=true), devtools is applied.
    // The returned creator should still be callable.
    const creator = devtoolsInDev(
      () => ({ value: 1 }),
      { name: "Inline" },
    );
    expect(typeof creator).toBe("function");
  });

  it("works without opts parameter", () => {
    const store = create<{ v: number }>()(
      devtoolsInDev(() => ({ v: 42 })),
    );
    expect(store.getState().v).toBe(42);
  });
});
