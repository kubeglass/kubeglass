// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { INPUT_CHUNK, inputChunks, InputSender } from "../input-sender";

describe("inputChunks", () => {
  it("leaves input that fits as it is", () => {
    expect(inputChunks("ls -la\r")).toEqual(["ls -la\r"]);
  });

  it("cuts long input into pieces, never between the halves of a character", () => {
    expect(inputChunks("abcdefg", 3)).toEqual(["abc", "def", "g"]);
    // An emoji is two code units; a cut after its first moves before it.
    expect(inputChunks("ab😀cd", 3)).toEqual(["ab", "😀c", "d"]);
    const big = "y".repeat(INPUT_CHUNK * 2 + 5);
    expect(inputChunks(big).map((c) => c.length)).toEqual([INPUT_CHUNK, INPUT_CHUNK, 5]);
  });
});

describe("InputSender", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends a few pieces at once and the rest at a pace, all in order", () => {
    const sent: string[] = [];
    const sender = new InputSender((piece) => { sent.push(piece); return true; });
    const pieces = Array.from({ length: 130 }, (_, i) => String(i % 10).repeat(INPUT_CHUNK));
    sender.push(pieces.join(""));
    expect(sent.length).toBe(100);
    // Typing waits behind the paste.
    sender.push("\r");
    // 50 a second after the burst.
    vi.advanceTimersByTime(200);
    expect(sent.length).toBeGreaterThan(100);
    expect(sent.length).toBeLessThanOrEqual(111);
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual([...pieces, "\r"]);
  });

  it("drops what is left when the socket closes", () => {
    let open = true;
    const sent: string[] = [];
    const sender = new InputSender((piece) => { if (!open) return false; sent.push(piece); return true; });
    sender.push("z".repeat(INPUT_CHUNK * 120));
    open = false;
    vi.advanceTimersByTime(5000);
    expect(sent.length).toBe(100);
    sender.stop();
  });
});
