// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { loading: vi.fn(() => "progress"), dismiss: vi.fn() } }));

import { kubeToast } from "@/components/notifications/Toast";

import { BULK_AT_ONCE, runBulk } from "../bulk";

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("runBulk", () => {
  it("runs a few at a time and settles in the items' order", async () => {
    let inFlight = 0;
    let most = 0;
    const results = await runBulk(Array.from({ length: 50 }, (_, i) => i), async (n) => {
      most = Math.max(most, ++inFlight);
      await new Promise((r) => setTimeout(r, n % 3));
      inFlight--;
      if (n === 7) throw new Error("refused");
      return n * 2;
    });
    expect(most).toBe(BULK_AT_ONCE);
    expect(results).toHaveLength(50);
    expect(results[3]).toEqual({ status: "fulfilled", value: 6 });
    expect(results[7]).toMatchObject({ status: "rejected", reason: new Error("refused") });
  });

  it("says how far it has got once it takes more than a moment, and takes the toast away at the end", async () => {
    vi.useFakeTimers();
    const going = runBulk(Array.from({ length: 40 }, (_, i) => i), () => new Promise((r) => setTimeout(r, 100)), { progress: (done, total) => `${done} of ${total}` });
    await vi.advanceTimersByTimeAsync(450);
    expect(kubeToast.loading).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(kubeToast.loading).toHaveBeenLastCalledWith(expect.stringMatching(/^1[6-9] of 40$/), undefined);
    await vi.advanceTimersByTimeAsync(300);
    // The same toast, a few times a second at most.
    expect(kubeToast.loading).toHaveBeenCalledTimes(2);
    expect(kubeToast.loading).toHaveBeenLastCalledWith(expect.stringMatching(/^2\d of 40$/), "progress");
    await vi.advanceTimersByTimeAsync(500);
    await going;
    expect(kubeToast.dismiss).toHaveBeenCalledWith("progress");
  });

  it("shows no toast for a quick one", async () => {
    await runBulk([1, 2, 3, 4, 5, 6], async () => undefined, { progress: () => "never" });
    expect(kubeToast.loading).not.toHaveBeenCalled();
    expect(kubeToast.dismiss).not.toHaveBeenCalled();
  });
});
