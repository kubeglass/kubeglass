// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api";

import { kubeRetry, QUERY_RETRY, queryRetryDelay, retryUpTo } from "../polling";

const answered = (status: number, retryAfterMs?: number) => new ApiError(status, "", { error: "x", message: "x" }, { retryAfterMs });

// The client retries a failed GET once itself; two more here sent a failing
// request six times, and the page showed the error after about 4.5 s.
describe("query retries", () => {
  it("try once more by default, on top of the client's own", () => {
    expect(QUERY_RETRY(0, answered(500))).toBe(true);
    expect(QUERY_RETRY(1, answered(500))).toBe(false);
  });

  // The rate limiter's 429 says to wait a second; the page showed the error until its next poll.
  it("try a 429 once more, after the wait it asks for", () => {
    for (const retry of [retryUpTo(3), kubeRetry]) {
      expect(retry(0, answered(429, 1000))).toBe(true);
      expect(retry(1, answered(429, 1000))).toBe(false);
    }
    expect(queryRetryDelay(0, answered(429, 2000))).toBe(2000);
    expect(queryRetryDelay(0, answered(429, 600_000))).toBe(10_000);
    expect(queryRetryDelay(0, answered(500))).toBe(1000);
    expect(queryRetryDelay(1, answered(500))).toBe(2000);
  });

  it("don't ask again what the server refused or doesn't have", () => {
    for (const status of [400, 403, 404, 409, 422]) expect(retryUpTo(3)(0, answered(status))).toBe(false);
    expect(retryUpTo(3)(0, new TypeError("Failed to fetch"))).toBe(true);
    expect(retryUpTo(3)(0, new DOMException("timed out", "TimeoutError"))).toBe(false);
  });
});
