// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tests for the sessionInterceptor module.
 *
 * Verifies session ID lifecycle: generation, persistence, header injection,
 * and response capture.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  captureSessionFromResponse,
  getSessionId,
  injectSessionHeader,
  setSessionId,
} from "../../lib/sessionInterceptor";

const STORAGE_KEY = "kubeglass-session-id";

describe("sessionInterceptor", () => {
  beforeEach(() => {
    // Clear the module-level cache so each test starts fresh.
    // setSessionId writes to both the in-memory cache and sessionStorage;
    // the subsequent sessionStorage.clear() ensures a truly clean slate.
    setSessionId("");
    sessionStorage.clear();
  });


  describe("getSessionId", () => {
    it("generates a UUID on first call", () => {
      const id = getSessionId();
      expect(id).toBeTruthy();
      // UUID v4 format: 8-4-4-4-12 hex chars.
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      );
    });

    it("returns the same ID on subsequent calls", () => {
      const id1 = getSessionId();
      const id2 = getSessionId();
      expect(id1).toBe(id2);
    });

    it("persists to sessionStorage", () => {
      const id = getSessionId();
      expect(sessionStorage.getItem(STORAGE_KEY)).toBe(id);
    });

    it("returns existing ID from sessionStorage", async () => {
      // Must reset modules so _cachedSessionId is null, otherwise the
      // in-memory cache takes precedence over sessionStorage.
      vi.resetModules();
      sessionStorage.setItem(STORAGE_KEY, "pre-existing-id");
      const mod = await import("../../lib/sessionInterceptor");
      expect(mod.getSessionId()).toBe("pre-existing-id");
    });
  });


  describe("setSessionId", () => {
    it("stores the session ID in sessionStorage", () => {
      setSessionId("new-session-id");
      expect(sessionStorage.getItem(STORAGE_KEY)).toBe("new-session-id");
    });

    it("overwrites an existing ID", () => {
      setSessionId("first");
      setSessionId("second");
      expect(sessionStorage.getItem(STORAGE_KEY)).toBe("second");
    });
  });


  describe("injectSessionHeader", () => {
    it("injects X-Session-ID into empty headers", () => {
      const id = getSessionId();
      const result = injectSessionHeader();
      expect(result["X-Session-ID"]).toBe(id);
    });

    it("merges with plain object headers", () => {
      const id = getSessionId();
      const result = injectSessionHeader({ "Content-Type": "application/json" });
      expect(result["Content-Type"]).toBe("application/json");
      expect(result["X-Session-ID"]).toBe(id);
    });

    it("merges with Headers instance", () => {
      const id = getSessionId();
      const headers = new Headers({ Authorization: "Bearer abc" });
      const result = injectSessionHeader(headers);
      expect(result["authorization"]).toBe("Bearer abc");
      expect(result["X-Session-ID"]).toBe(id);
    });

    it("merges with array-style headers", () => {
      const id = getSessionId();
      const result = injectSessionHeader([["Accept", "application/json"]]);
      expect(result["Accept"]).toBe("application/json");
      expect(result["X-Session-ID"]).toBe(id);
    });
  });


  describe("captureSessionFromResponse", () => {
    it("updates session ID when server returns a different one", () => {
      getSessionId(); // generate initial ID
      const serverUUID = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
      const response = new Response(null, {
        headers: { "X-Session-ID": serverUUID },
      });
      captureSessionFromResponse(response);
      expect(getSessionId()).toBe(serverUUID);
    });

    it("does not change session ID when server returns the same one", () => {
      const id = getSessionId();
      const response = new Response(null, {
        headers: { "X-Session-ID": id },
      });
      captureSessionFromResponse(response);
      expect(getSessionId()).toBe(id);
    });

    it("does nothing when response has no X-Session-ID header", () => {
      const id = getSessionId();
      const response = new Response(null);
      captureSessionFromResponse(response);
      expect(getSessionId()).toBe(id);
    });
  });
});
