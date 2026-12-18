// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import {
  API_BASE_DELAY,
  API_MAX_RETRIES,
  MAX_NOTIFICATIONS,
  QUERY_STALE_TIME,
} from "../constants";

describe("constants", () => {
  // MAX_NOTIFICATIONS
  describe("MAX_NOTIFICATIONS", () => {
    it("is defined and is a number", () => {
      expect(MAX_NOTIFICATIONS).toBeDefined();
      expect(typeof MAX_NOTIFICATIONS).toBe("number");
    });

    it("is a positive integer", () => {
      expect(MAX_NOTIFICATIONS).toBeGreaterThan(0);
      expect(Number.isInteger(MAX_NOTIFICATIONS)).toBe(true);
    });

    it("is at least 100 to provide reasonable notification history", () => {
      expect(MAX_NOTIFICATIONS).toBeGreaterThanOrEqual(100);
    });
  });

  // QUERY_STALE_TIME
  describe("QUERY_STALE_TIME", () => {
    it("is defined and is a number", () => {
      expect(QUERY_STALE_TIME).toBeDefined();
      expect(typeof QUERY_STALE_TIME).toBe("number");
    });

    it("is a positive value in milliseconds", () => {
      expect(QUERY_STALE_TIME).toBeGreaterThan(0);
    });

    it("is within a reasonable range (1s - 60s)", () => {
      expect(QUERY_STALE_TIME).toBeGreaterThanOrEqual(1_000);
      expect(QUERY_STALE_TIME).toBeLessThanOrEqual(60_000);
    });
  });

  // API_MAX_RETRIES
  describe("API_MAX_RETRIES", () => {
    it("is defined and is a number", () => {
      expect(API_MAX_RETRIES).toBeDefined();
      expect(typeof API_MAX_RETRIES).toBe("number");
    });

    it("is a positive integer", () => {
      expect(API_MAX_RETRIES).toBeGreaterThan(0);
      expect(Number.isInteger(API_MAX_RETRIES)).toBe(true);
    });

    it("does not exceed 10 to avoid excessive retries", () => {
      expect(API_MAX_RETRIES).toBeLessThanOrEqual(10);
    });
  });

  // API_BASE_DELAY
  describe("API_BASE_DELAY", () => {
    it("is defined and is a number", () => {
      expect(API_BASE_DELAY).toBeDefined();
      expect(typeof API_BASE_DELAY).toBe("number");
    });

    it("is a positive value in milliseconds", () => {
      expect(API_BASE_DELAY).toBeGreaterThan(0);
    });

    it("is reasonable for exponential backoff (100ms - 5s)", () => {
      expect(API_BASE_DELAY).toBeGreaterThanOrEqual(100);
      expect(API_BASE_DELAY).toBeLessThanOrEqual(5_000);
    });
  });
});
