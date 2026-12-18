// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a shell tab sends: the input typed or pasted, as terminal_input
 * messages in order. The server closes a socket that sends one message over
 * 1 MiB (internal/ws maxMessageSize) and drops messages past 100 a second
 * after a burst of 200 (the local shell's limiter), so a paste goes in
 * pieces, at a pace the server takes.
 */

/**
 * The most UTF-16 code units of input in one message. JSON writes a
 * control character as six bytes (\u001b), so even a piece of only those
 * stays under 400 KiB.
 */
export const INPUT_CHUNK = 64 * 1024;

/** Pieces sent at once before the pace below applies, well under the server's burst. */
const BURST = 100;
/** Pieces a second after a burst, half the server's limit. */
const PER_SECOND = 50;

/** data in pieces of at most size code units, never between the two halves of a character. */
export function inputChunks(data: string, size = INPUT_CHUNK): string[] {
  if (data.length <= size) return [data];
  const out: string[] = [];
  for (let start = 0; start < data.length;) {
    let end = Math.min(start + size, data.length);
    // A high surrogate at the end would split an emoji between messages.
    const last = data.charCodeAt(end - 1);
    if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
    out.push(data.slice(start, end));
    start = end;
  }
  return out;
}

/**
 * Sends input through send in pieces and in order: at once while the
 * pieces are few, at PER_SECOND after a burst. Input typed while a paste
 * is still going waits behind it.
 */
export class InputSender {
  private queue: string[] = [];
  private tokens = BURST;
  private refilledAt = Date.now();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly send: (piece: string) => boolean) {}

  push(data: string) {
    if (!data) return;
    this.queue.push(...inputChunks(data));
    this.drain();
  }

  /** Drops what hasn't been sent, for a socket that closed. */
  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
  }

  private drain() {
    if (this.timer) return;
    const now = Date.now();
    this.tokens = Math.min(BURST, this.tokens + ((now - this.refilledAt) / 1000) * PER_SECOND);
    this.refilledAt = now;
    while (this.queue.length > 0 && this.tokens >= 1) {
      if (!this.send(this.queue[0]!)) {
        // The socket isn't open: nothing more can go.
        this.queue = [];
        return;
      }
      this.queue.shift();
      this.tokens--;
    }
    if (this.queue.length > 0) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.drain();
      }, 1000 / PER_SECOND);
    }
  }
}
