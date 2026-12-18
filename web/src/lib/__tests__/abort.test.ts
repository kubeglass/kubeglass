// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { anySignal } from "@/lib/abort";

describe.each([
  ["with AbortSignal.any", false],
  ["in a browser without it", true],
])("anySignal %s", (_name, without) => {
  const any = AbortSignal.any;
  beforeEach(() => {
    if (without) (AbortSignal as { any?: unknown }).any = undefined;
  });
  afterEach(() => {
    (AbortSignal as { any?: unknown }).any = any;
  });

  it("aborts when any of the signals does, for its reason", () => {
    const a = new AbortController();
    const b = new AbortController();
    const signal = anySignal([a.signal, b.signal]);
    expect(signal.aborted).toBe(false);
    const reason = new DOMException("timed out", "TimeoutError");
    b.abort(reason);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe(reason);
    a.abort();
    expect(signal.reason).toBe(reason);
  });

  it("is aborted at once when a signal is already", () => {
    const a = new AbortController();
    a.abort("gone");
    const signal = anySignal([new AbortController().signal, a.signal]);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe("gone");
  });
});
