// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tests for the HTTP client (`api.ts`).
 *
 * Exercises GET/POST/PUT/PATCH/DELETE verbs, the CSRF header, 401 interception,
 * retry logic with exponential backoff, AbortSignal propagation,
 * error responses, 204 No Content, and demo-mode bypass.
 */

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

// Mocks - must be declared *before* the module under test is imported so
// vi.mock() hoisting resolves correctly.

// Mock the Toast module so 401-handling doesn't try to render UI.
vi.mock("@/components/notifications/Toast", () => ({
  kubeToast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

// Mock the constants so we can use small, predictable values.
vi.mock("@/lib/constants", () => ({
  API_MAX_RETRIES: 2,
  API_BASE_DELAY: 100,
  API_REQUEST_TIMEOUT_MS: 30_000,
  MAX_ETAG_CACHE_SIZE: 200,
}));

vi.mock("@/lib/demo-data", () => ({
  getDemoResponse: vi.fn((_path: string) => ({ demo: true })),
}));

const {
  appStoreState,
  appStoreGetState,
  fleetStoreSetState,
  workspaceStoreSetState,
} = vi.hoisted(() => {
  const state = {
    impersonation: null as { user: string; groups: string[] } | null,
    currentContext: "",
    contextConfirmed: false,
    isSwitchingContext: false,
    switchingContextName: "",
    clusterMarks: {} as Record<string, { readOnly?: boolean }>,
    resetTransientState: vi.fn(),
    setDemoActive: vi.fn(),
    setBackendHealthy: vi.fn(),
  };

  return {
    appStoreState: state,
    appStoreGetState: vi.fn(() => state),
    fleetStoreSetState: vi.fn(),
    workspaceStoreSetState: vi.fn(),
  };
});

vi.mock("@/stores/appStore", () => ({
  useAppStore: Object.assign(
    () => ({}),
    { getState: appStoreGetState },
  ),
}));

vi.mock("@/stores/fleetStore", () => ({
  useFleetStore: Object.assign(() => ({}), { setState: fleetStoreSetState }),
}));

vi.mock("@/stores/workspaceStore", () => ({
  useWorkspaceStore: Object.assign(() => ({}), { setState: workspaceStoreSetState }),
}));

// We need to control `import.meta.env` flags.  Vitest exposes them as
// properties on `import.meta.env`, so we monkey-patch in each suite.
// The real module reads `import.meta.env.VITE_DEMO_MODE` at *parse* time
// and captures it in a module-level `const _demoMode`.  To test both
// demo-on and demo-off we therefore need two separate module evaluations.

// The Toast mock is set up above (vi.mock) - no runtime import needed here.

import { apiClient, ApiError, initDemoMode, isDemoMode, retryWontHelp } from "../api";
import { resetSignInRedirect, setAuthSession, signInProblem } from "../auth";
import { useClusterSetup } from "../cluster-setup";
import { setDemoMode } from "../demoMode";
import { SESSION_CONTEXT_EVENT } from "../ws-url";

// Helpers

/** Creates a minimal `Response`-like object understood by the `fetch` mock. */
function jsonResponse(body: unknown, status = 200, statusText = "OK"): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body)),
    headers: new Headers(),
    redirected: false,
    type: "basic",
    url: "",
    clone: () => jsonResponse(body, status, statusText),
    body: null,
    bodyUsed: false,
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    blob: () => Promise.resolve(new Blob()),
    formData: () => Promise.resolve(new FormData()),
    bytes: () => Promise.resolve(new Uint8Array()),
  } as unknown as Response;
}

function noContentResponse(): Response {
  return jsonResponse("", 204, "No Content");
}

function errorResponse(status: number, body: unknown, statusText = "Error"): Response {
  return jsonResponse(body, status, statusText);
}

// Setup

let fetchMock: Mock;

beforeEach(() => {
  fetchMock = vi.fn();
  globalThis.fetch = fetchMock;
  localStorage.clear();
  sessionStorage.clear();
  setDemoMode(false);
  vi.restoreAllMocks();
  appStoreState.impersonation = null;
  appStoreState.resetTransientState.mockReset();
  appStoreState.setDemoActive.mockReset();
  appStoreState.setBackendHealthy.mockReset();
  appStoreGetState.mockClear();
  fleetStoreSetState.mockReset();
  workspaceStoreSetState.mockReset();
});

// GET requests

describe("apiClient.get", () => {
  it("returns parsed JSON from a successful response", async () => {
    const payload = { items: [1, 2, 3] };
    fetchMock.mockResolvedValueOnce(jsonResponse(payload));

    const result = await apiClient.get<typeof payload>("/api/v1/pods");

    expect(result).toEqual(payload);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/pods");
    expect(init.method).toBe("GET");
  });

  it("appends query params when `params` is provided", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiClient.get("/api/v1/pods", {
      params: { namespace: "default", limit: "10" },
    });

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain("namespace=default");
    expect(url).toContain("limit=10");
  });

  it("does not set Content-Type header on GET requests", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}));

    await apiClient.get("/api/v1/pods");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBeUndefined();
  });
});

// POST / PUT / PATCH / DELETE

describe("apiClient mutating methods", () => {
  it("POST sends JSON body and sets Content-Type", async () => {
    const body = { name: "my-pod" };
    fetchMock.mockResolvedValueOnce(jsonResponse({ created: true }));

    const result = await apiClient.post("/api/v1/pods", body);

    expect(result).toEqual({ created: true });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.body).toBe(JSON.stringify(body));
    const headers = init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
  });

  it("PUT sends JSON body with correct method", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ updated: true }));

    await apiClient.put("/api/v1/pods/my-pod", { replicas: 3 });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("PUT");
    expect(init.body).toBe(JSON.stringify({ replicas: 3 }));
  });

  it("PATCH sends body with PATCH method", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ patched: true }));

    await apiClient.patch("/api/v1/pods/my-pod", { labels: { env: "test" } });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("PATCH");
  });

  it("DELETE uses DELETE method and no body by default", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ deleted: true }));

    await apiClient.delete("/api/v1/pods/my-pod");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("DELETE");
    expect(init.body).toBeUndefined();
  });
});

// Sign-in: the session cookie, the CSRF header and 401s

describe("sign-in sessions", () => {
  afterEach(() => {
    setAuthSession(null);
    resetSignInRedirect();
  });

  it("sends no Authorization header: the browser's cookie signs requests in", async () => {
    sessionStorage.setItem("kubeglass-token", "a-token-in-session-storage");
    fetchMock.mockResolvedValueOnce(jsonResponse({}));

    await apiClient.get("/api/v1/pods");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)["Authorization"]).toBeUndefined();
  });

  it("sends the session's CSRF token with changes, not with reads", async () => {
    setAuthSession({ mode: "oidc", signedIn: true, csrfToken: "csrf-123" });
    fetchMock.mockResolvedValue(jsonResponse({}));

    await apiClient.get("/api/v1/pods");
    await apiClient.post("/api/v1/namespaces/default/pods", { kind: "Pod" });

    const get = fetchMock.mock.calls[0]![1] as RequestInit;
    const post = fetchMock.mock.calls[1]![1] as RequestInit;
    expect((get.headers as Record<string, string>)["X-CSRF-Token"]).toBeUndefined();
    expect((post.headers as Record<string, string>)["X-CSRF-Token"]).toBe("csrf-123");
  });

  it("sends the browser to sign in again when the session ended, returning to this page", async () => {
    setAuthSession({ mode: "oidc", signedIn: true, csrfToken: "csrf-123" });
    window.history.replaceState(null, "", "/resources/pods/default?view=table");
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, pathname: "/resources/pods/default", search: "?view=table", hash: "" });
    fetchMock.mockResolvedValue(errorResponse(401, { error: "sign_in_required", message: "Sign in to continue." }, "Unauthorized"));

    await expect(apiClient.get("/api/v1/pods")).rejects.toThrow(ApiError);
    await expect(apiClient.get("/api/v1/services")).rejects.toThrow(ApiError);

    expect(assign).toHaveBeenCalledOnce();
    expect(assign).toHaveBeenCalledWith("/sign-in?next=%2Fresources%2Fpods%2Fdefault%3Fview%3Dtable&reason=expired");
    expect(appStoreState.resetTransientState).not.toHaveBeenCalled();
  });

  it("doesn't redirect for a 401 the cluster gave KubeGlass in oidc mode, and keeps the tab's state", async () => {
    setAuthSession({ mode: "oidc", signedIn: true });
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign });
    fetchMock.mockResolvedValueOnce(errorResponse(401, { error: "unauthorized", message: "Unauthorized" }, "Unauthorized"));

    await expect(apiClient.get("/api/v1/pods")).rejects.toThrow(ApiError);
    expect(assign).not.toHaveBeenCalled();
    expect(appStoreState.resetTransientState).not.toHaveBeenCalled();
  });

  it("shows the sign-in advice, without going to the sign-in page, when the browser sent two session cookies", async () => {
    for (const mode of ["oidc", "token"]) {
      resetSignInRedirect();
      setAuthSession({ mode, signedIn: true });
      const assign = vi.fn();
      vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, pathname: "/apps", search: "", hash: "" });
      fetchMock.mockResolvedValueOnce(errorResponse(401, { error: "cookie_conflict", message: "two cookies" }, "Unauthorized"));

      await expect(apiClient.get("/api/v1/pods")).rejects.toThrow(ApiError);
      expect(assign).not.toHaveBeenCalled();
      expect(signInProblem()).toBe("cookie_conflict");
    }
    resetSignInRedirect();
  });

  it("asks for a new token when the cluster stops accepting it (token mode)", async () => {
    setAuthSession({ mode: "token", signedIn: true });
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, pathname: "/", search: "", hash: "" });
    fetchMock.mockResolvedValueOnce(errorResponse(401, { error: "unauthorized" }, "Unauthorized"));

    await expect(apiClient.get("/api/v1/pods")).rejects.toThrow(ApiError);
    expect(assign).toHaveBeenCalledWith("/sign-in?reason=expired");
  });
});

// 401 interception

describe("401 handling", () => {
  // A cluster refusing the kubeconfig's credentials turned the app-wide
  // watches off (contextConfirmed) and said "Sign in again" in local mode.
  it("keeps the tab's state on a cluster's 401, and says which cluster refused the kubeconfig's credentials", async () => {
    const { kubeToast } = await import("@/components/notifications/Toast");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    setAuthSession({ mode: "local", signedIn: false });
    appStoreState.currentContext = "lab";
    try {
      fetchMock.mockResolvedValueOnce(errorResponse(401, { error: "unauthorized", message: "authentication required" }, "Unauthorized"));
      await expect(apiClient.get("/api/v1/pods")).rejects.toThrow(ApiError);
      expect(appStoreState.resetTransientState).not.toHaveBeenCalled();
      expect(kubeToast.error).toHaveBeenLastCalledWith("lab refused the kubeconfig's credentials. If they expired, renew them with the tool that made them (a cloud provider's login command, for example), then try again.");

      // A row of another cluster names that one.
      vi.setSystemTime(Date.now() + 60_000);
      fetchMock.mockResolvedValueOnce(errorResponse(401, { error: "unauthorized", message: "authentication required" }, "Unauthorized"));
      await expect(apiClient.get("/api/v1/pods", { cluster: "eu" })).rejects.toThrow(ApiError);
      expect(kubeToast.error).toHaveBeenLastCalledWith(expect.stringMatching(/^eu refused the kubeconfig's credentials/));
    } finally {
      appStoreState.currentContext = "";
      setAuthSession(null);
      vi.useRealTimers();
    }
  });

  it("does not retry on 401 (client error)", async () => {
    fetchMock.mockResolvedValue(errorResponse(401, "Unauthorized", "Unauthorized"));

    await expect(apiClient.get("/api/v1/pods")).rejects.toThrow(ApiError);

    // With retries = 2, a retried request would call fetch up to 3 times.
    // 401 is a 4xx so it should NOT be retried.
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

// Error responses

describe("error responses", () => {
  // KubeGlass's rate limiter answers 429 with Retry-After: 1.
  it("says how long a 429 asks to wait", async () => {
    const res = errorResponse(429, { error: "rate_limited", message: "too many requests" }, "Too Many Requests");
    res.headers.set("Retry-After", "2");
    fetchMock.mockResolvedValueOnce(res);
    const err = await apiClient.get("/api/v1/pods").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).retryAfterMs).toBe(2000);
  });

  it("throws ApiError with status, statusText, and parsed JSON body", async () => {
    const body = { message: "Pod not found" };
    fetchMock.mockResolvedValueOnce(errorResponse(404, body, "Not Found"));

    try {
      await apiClient.get("/api/v1/pods/missing");
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(404);
      expect(apiErr.statusText).toBe("Not Found");
      expect(apiErr.body).toEqual(body);
    }
  });

  it("falls back to raw text body when JSON parsing fails", async () => {
    const rawBody = "plain text error";
    const res = {
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      text: () => Promise.resolve(rawBody),
      headers: new Headers(),
    } as unknown as Response;
    fetchMock.mockResolvedValueOnce(res);

    try {
      // Use retries: 0 to avoid retrying. The 500 would otherwise be retried
      // and subsequent calls would get undefined from the exhausted mock.
      await apiClient.get("/api/v1/pods", { retries: 0 });
      expect.unreachable("should have thrown");
    } catch (err) {
      const apiErr = err as ApiError;
      // The raw text could not be JSON-parsed, so body is the raw string.
      expect(apiErr.body).toBe(rawBody);
    }
  });

  it("does not retry 4xx errors", async () => {
    fetchMock.mockResolvedValue(errorResponse(422, { reason: "invalid" }, "Unprocessable Entity"));

    await expect(apiClient.get("/api/v1/pods")).rejects.toThrow(ApiError);

    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

// 204 No Content

describe("204 No Content", () => {
  it("returns undefined for 204 responses", async () => {
    fetchMock.mockResolvedValueOnce(noContentResponse());

    const result = await apiClient.delete("/api/v1/pods/my-pod");

    expect(result).toBeUndefined();
  });
});

// Retry logic with exponential backoff

describe("retry logic", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries on 5xx errors up to the configured max retries", async () => {
    // API_MAX_RETRIES is mocked to 2, so total attempts = 3 (initial + 2 retries).
    fetchMock
      .mockResolvedValueOnce(errorResponse(503, "Service Unavailable", "Service Unavailable"))
      .mockResolvedValueOnce(errorResponse(503, "Service Unavailable", "Service Unavailable"))
      .mockResolvedValueOnce(errorResponse(503, "Service Unavailable", "Service Unavailable"));

    const promise = apiClient.get("/api/v1/pods");
    // Prevent Node.js PromiseRejectionHandledWarning - the rejection is
    // asserted below but occurs before the handler is attached.
    promise.catch(() => {});

    // Drain all timers and their resulting microtask chains in one shot.
    await vi.runAllTimersAsync();

    await expect(promise).rejects.toThrow(ApiError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries a 503 without KubeGlass's error code: a proxy's in front of it, which may pass", async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(503, "<html>503 Service Temporarily Unavailable</html>", "Service Unavailable"))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const promise = apiClient.get("/api/v1/pods");
    await vi.advanceTimersByTimeAsync(100);

    await expect(promise).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // A retry within seconds gets the same answer: KubeGlass would wait 30 s again, or still have no client or metrics source.
  it.each(["request_timeout", "NO_CLIENT", "metrics_unavailable"])("doesn't send a request again after KubeGlass's 503 %s", async (code) => {
    fetchMock.mockResolvedValue(errorResponse(503, { error: code, message: "KubeGlass stopped waiting for the request after 30s" }, "Service Unavailable"));

    const promise = apiClient.get("/api/v1/problems");
    promise.catch(() => {});
    await vi.runAllTimersAsync();

    await expect(promise).rejects.toMatchObject({ status: 503, errorCode: code });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // A Files listing that took the container 20 seconds would take as long again: the user waited 41 s for the second.
  it("doesn't send a request again after KubeGlass's 504 timeout", async () => {
    fetchMock.mockResolvedValue(errorResponse(504, { error: "timeout", message: "Listing this folder took longer than 20 seconds, so KubeGlass stopped waiting." }, "Gateway Timeout"));

    const promise = apiClient.get("/api/v1/namespaces/shop/pods/web-1/files", { params: { path: "/tmp", container: "app" } });
    promise.catch(() => {});
    await vi.runAllTimersAsync();

    await expect(promise).rejects.toMatchObject({ status: 504, errorCode: "timeout" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("retries a 504 without KubeGlass's error code: a proxy's, which may pass", async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(504, "<html>504 Gateway Time-out</html>", "Gateway Timeout"))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const promise = apiClient.get("/api/v1/pods");
    await vi.advanceTimersByTimeAsync(100);

    await expect(promise).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("doesn't send a request again after it timed out", async () => {
    fetchMock.mockRejectedValue(new DOMException("The operation timed out.", "TimeoutError"));

    const promise = apiClient.get("/api/v1/problems");
    promise.catch(() => {});
    await vi.runAllTimersAsync();

    await expect(promise).rejects.toMatchObject({ name: "TimeoutError" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["post", "put", "patch", "delete"] as const)("does not retry %s on 5xx or network errors", async (verb) => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(504, "Gateway Timeout", "Gateway Timeout"))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const promise = verb === "delete" ? apiClient.delete("/api/v1/pods/x") : apiClient[verb]("/api/v1/pods/x", {});
    promise.catch(() => {});
    await vi.runAllTimersAsync();

    await expect(promise).rejects.toThrow(ApiError);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // A 429 (the rate limit) means the change wasn't made: a bulk delete's refused ones failed for good.
  it("sends a change refused with 429 again after its Retry-After", async () => {
    const tooMany = () => {
      const res = errorResponse(429, { error: "rate_limited", message: "rate limit exceeded; retry in a second" }, "Too Many Requests");
      res.headers.set("Retry-After", "1");
      return res;
    };
    fetchMock.mockResolvedValueOnce(tooMany()).mockResolvedValueOnce(tooMany()).mockResolvedValueOnce(noContentResponse());
    const promise = apiClient.delete("/api/v1/namespaces/shop/configmaps/cm-1");
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1001);
    await expect(promise).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("gives up on a change refused with 429 after a few tries, and leaves a read's 429 to its query", async () => {
    fetchMock.mockImplementation(async () => {
      const res = errorResponse(429, { error: "rate_limited", message: "rate limit exceeded; retry in a second" }, "Too Many Requests");
      res.headers.set("Retry-After", "1");
      return res;
    });
    const change = apiClient.post("/api/v1/namespaces/shop/deployments/web/restart").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await change).toMatchObject({ status: 429 });
    const tries = fetchMock.mock.calls.length;
    expect(tries).toBeGreaterThan(2);
    expect(tries).toBeLessThan(10);
    fetchMock.mockClear();
    const read = apiClient.get("/api/v1/pods").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await read).toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // A disruption budget's refusal of an eviction is a 429 that waiting a second won't change: it was sent 5 times over 15 s.
  it("sends a change once when its 429 isn't the rate limit's and names no wait", async () => {
    fetchMock.mockResolvedValue(errorResponse(429, { error: "eviction_blocked", message: "Cannot evict pod as it would violate the pod's disruption budget." }, "Too Many Requests"));
    const evict = apiClient.post("/api/v1/namespaces/shop/pods/web-1/evict").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(await evict).toMatchObject({ status: 429, errorCode: "eviction_blocked" });
    expect(fetchMock).toHaveBeenCalledOnce();
    // One that names a wait is sent again after it.
    fetchMock.mockReset();
    const busy = errorResponse(429, { error: "too_many_requests", message: "the API server is busy" }, "Too Many Requests");
    busy.headers.set("Retry-After", "1");
    fetchMock.mockResolvedValueOnce(busy).mockResolvedValueOnce(noContentResponse());
    const change = apiClient.delete("/api/v1/namespaces/shop/configmaps/cm-1");
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(change).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries a change when the caller asks for retries", async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(503, "Service Unavailable", "Service Unavailable"))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const promise = apiClient.post("/api/v1/search", {}, { retries: 1 });
    await vi.advanceTimersByTimeAsync(100);

    await expect(promise).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("succeeds after transient failures when a retry succeeds", async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(500, "Internal Server Error", "Error"))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const promise = apiClient.get("/api/v1/pods");

    // First retry delay: 100 * 2^0 = 100ms
    await vi.advanceTimersByTimeAsync(100);

    const result = await promise;
    expect(result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries on network errors (fetch rejection)", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(jsonResponse({ recovered: true }));

    const promise = apiClient.get("/api/v1/pods");

    await vi.advanceTimersByTimeAsync(100);

    const result = await promise;
    expect(result).toEqual({ recovered: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses exponential backoff delays", async () => {
    // All attempts fail - we just want to verify timing.
    fetchMock.mockResolvedValue(errorResponse(500, "err", "Error"));

    const promise = apiClient.get("/api/v1/pods");
    promise.catch(() => {}); // suppress PromiseRejectionHandledWarning

    // Flush microtasks so the async preamble (dynamic imports etc.) settles
    // and the first fetch call is made.
    await vi.advanceTimersByTimeAsync(0);

    // After initial call, first backoff = 100ms
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(99);
    expect(fetchMock).toHaveBeenCalledTimes(1); // not yet

    await vi.advanceTimersByTimeAsync(1); // total 100ms
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Second backoff = 200ms
    await vi.advanceTimersByTimeAsync(199);
    expect(fetchMock).toHaveBeenCalledTimes(2); // not yet

    await vi.advanceTimersByTimeAsync(1); // total 200ms
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Drain any remaining microtasks so the promise fully settles.
    await vi.runAllTimersAsync();
    await expect(promise).rejects.toThrow();
  });

  it("respects custom retries option", async () => {
    fetchMock.mockResolvedValue(errorResponse(500, "err", "Error"));

    const promise = apiClient.get("/api/v1/pods", { retries: 0 });

    await expect(promise).rejects.toThrow(ApiError);
    expect(fetchMock).toHaveBeenCalledOnce(); // zero retries -> 1 attempt
  });
});

describe("retryWontHelp", () => {
  const kubeglass503 = (error: string) => new ApiError(503, "Service Unavailable", { error, message: "…" });

  it("is true for a request that timed out and KubeGlass's 503s for what lasts", () => {
    expect(retryWontHelp(new DOMException("The operation timed out.", "TimeoutError"))).toBe(true);
    for (const code of ["request_timeout", "NO_CLIENT", "metrics_unavailable", "prometheus_required", "prometheus_other_cluster"]) {
      expect(retryWontHelp(kubeglass503(code))).toBe(true);
    }
  });

  it("is false for what may pass: no answer, a proxy's 503, the API server's 502, other 5xx", () => {
    expect(retryWontHelp(new TypeError("Failed to fetch"))).toBe(false);
    expect(retryWontHelp(new ApiError(503, "Service Unavailable", "<html>503</html>"))).toBe(false);
    expect(retryWontHelp(new ApiError(502, "Bad Gateway", { error: "api_unavailable", message: "…" }))).toBe(false);
    expect(retryWontHelp(new ApiError(500, "Internal Server Error", { error: "internal_error", message: "…" }))).toBe(false);
    expect(retryWontHelp(new ApiError(504, "Gateway Timeout", ""))).toBe(false);
  });
});

// AbortSignal

describe("AbortSignal support", () => {
  it("passes the signal through to fetch", async () => {
    const controller = new AbortController();
    fetchMock.mockResolvedValueOnce(jsonResponse({}));

    await apiClient.get("/api/v1/pods", { signal: controller.signal });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    // The signal is now wrapped with AbortSignal.any() to add a per-request
    // timeout, so it won't be the exact same reference. Verify it's an
    // AbortSignal and that aborting the controller propagates.
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal!.aborted).toBe(false);
    controller.abort();
    expect(init.signal!.aborted).toBe(true);
  });

  it("throws AbortError immediately without retrying when aborted", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();

    const abortError = new DOMException("The operation was aborted.", "AbortError");
    fetchMock.mockRejectedValueOnce(abortError);

    await expect(
      apiClient.get("/api/v1/pods", { signal: controller.signal }),
    ).rejects.toThrow();

    // Must NOT retry aborted requests.
    expect(fetchMock).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("propagates AbortError when signal is aborted mid-request", async () => {
    const controller = new AbortController();

    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      // Simulate the abort happening during the request
      controller.abort();
      if (init.signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      return jsonResponse({});
    });

    await expect(
      apiClient.get("/api/v1/pods", { signal: controller.signal }),
    ).rejects.toThrow("aborted");

    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

// Demo mode

describe("isDemoMode", () => {
  it("returns false when VITE_DEMO_MODE is not set to 'true'", () => {
    // The module was imported with the default env (no VITE_DEMO_MODE=true),
    // so isDemoMode() should return false.
    expect(isDemoMode()).toBe(false);
  });
});

describe("demo mode (dynamic import test)", () => {
  // Because `_demoMode` is captured at module parse time, we test the
  // demo-mode branch by importing a fresh copy of the module with the
  // env variable set.  We use `vi.importActual` + `vi.doMock` pattern.

  it("returns mock data without calling fetch when demo mode is enabled", async () => {
    // Temporarily override import.meta.env.VITE_DEMO_MODE
    const originalEnv = import.meta.env.VITE_DEMO_MODE;
    // @ts-expect-error -- Vitest env overrides for testing
    import.meta.env.VITE_DEMO_MODE = "true";

    // Re-import to get a fresh module evaluation where _demoMode = true.
    vi.resetModules();

    // Re-mock dependencies for the fresh module
    vi.doMock("@/components/notifications/Toast", () => ({
      kubeToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
    }));
    vi.doMock("@/lib/constants", () => ({
      API_MAX_RETRIES: 2,
      API_BASE_DELAY: 100,
    }));
    vi.doMock("@/lib/demo-data", () => ({
      getDemoResponse: vi.fn(() => ({ demo: true, pods: [] })),
    }));

    const { apiClient: demoClient, isDemoMode: demoIsDemoMode } = await import("../api");

    expect(demoIsDemoMode()).toBe(true);

    const result = await demoClient.get("/api/v1/pods");
    expect(result).toEqual({ demo: true, pods: [] });

    // fetch should never have been called
    expect(fetchMock).not.toHaveBeenCalled();

    // Clean up
    // @ts-expect-error -- Vitest env overrides for testing
    import.meta.env.VITE_DEMO_MODE = originalEnv;
    vi.resetModules();
  });
});

// Edge cases

describe("edge cases", () => {
  it("sends body as undefined when no body is provided for POST", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiClient.post("/api/v1/actions");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.body).toBeUndefined();
  });

  it("constructs correct URL with BASE_URL empty string", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}));

    await apiClient.get("/api/v1/pods");

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe("/api/v1/pods");
  });

  it("throws last error after all retries are exhausted", async () => {
    vi.useFakeTimers();
    const networkError = new TypeError("Failed to fetch");
    fetchMock.mockRejectedValue(networkError);

    const promise = apiClient.get("/api/v1/pods");
    promise.catch(() => {}); // suppress PromiseRejectionHandledWarning

    // Drain all retry timers and microtask chains.
    await vi.runAllTimersAsync();

    await expect(promise).rejects.toThrow("Failed to fetch");
    vi.useRealTimers();
  });
});

describe("initDemoMode", () => {
  it("activates demo mode and syncs the app store when the backend reports demo mode", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ demoMode: true }));

    await initDemoMode();

    expect(fetchMock).toHaveBeenCalledWith("/api/v1/demo-config", expect.objectContaining({
      signal: expect.any(AbortSignal),
    }));
    expect(isDemoMode()).toBe(true);
    expect(appStoreState.setDemoActive).toHaveBeenCalledWith(true);
    expect(appStoreState.setBackendHealthy).toHaveBeenCalledWith(true);
  });
});

describe("initDemoMode in setup mode", () => {
  it("keeps the kubeconfig's contexts for the setup screen, and notes that the server answered", async () => {
    setDemoMode(false);
    useClusterSetup.setState({ info: null, checked: false, serverAnswered: false });
    fetchMock.mockResolvedValueOnce(jsonResponse({ waitingForCluster: true, reason: "no current context", kubeconfigPath: "/home/me/.kube/config", contexts: ["kind-dev", "prod"] }));
    await initDemoMode();
    expect(useClusterSetup.getState()).toMatchObject({
      checked: true,
      serverAnswered: true,
      info: { reason: "no current context", kubeconfigPath: "/home/me/.kube/config", contexts: ["kind-dev", "prod"] },
    });
  });

  it("is done checking when the server doesn't answer, without saying it did", async () => {
    setDemoMode(false);
    useClusterSetup.setState({ info: null, checked: false, serverAnswered: false });
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await initDemoMode();
    expect(useClusterSetup.getState()).toMatchObject({ checked: true, serverAnswered: false, info: null });
  });
});

// ETag caching (conditional GET / 304 Not Modified)

describe("ETag caching", () => {
  it("caches ETag from response and sends If-None-Match on next GET", async () => {
    const body = { items: [{ name: "pod-1" }] };
    const headers = new Headers({ ETag: '"abc123"' });
    const res1 = {
      ...jsonResponse(body),
      headers,
    } as unknown as Response;
    fetchMock.mockResolvedValueOnce(res1);

    // First request - caches the ETag.
    await apiClient.get("/api/v1/pods");

    // Second request - should send If-None-Match.
    fetchMock.mockResolvedValueOnce(jsonResponse({ items: [] }));
    await apiClient.get("/api/v1/pods");

    const [, secondInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    const h = secondInit.headers as Record<string, string>;
    expect(h["If-None-Match"]).toBe('"abc123"');
  });

  it("keeps nothing the server marks no-store, such as a Secret's values", async () => {
    const headers = new Headers({ ETag: '"secret-values"', "Cache-Control": "no-store" });
    fetchMock.mockResolvedValueOnce({ ...jsonResponse({ data: { data: { password: "aHVudGVyMg==" } } }), headers });
    await apiClient.get("/api/v1/namespaces/shop/secrets/db?showValues=true");

    fetchMock.mockResolvedValueOnce(jsonResponse({ data: {} }));
    await apiClient.get("/api/v1/namespaces/shop/secrets/db?showValues=true");
    const [, secondInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect((secondInit.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
  });

  it("returns cached data on 304 Not Modified", async () => {
    const body = { items: [{ name: "cached-pod" }] };
    const headers = new Headers({ ETag: '"etag-304"' });
    const res1 = {
      ...jsonResponse(body),
      headers,
    } as unknown as Response;
    fetchMock.mockResolvedValueOnce(res1);

    const first = await apiClient.get("/api/v1/ns");
    expect(first).toEqual(body);

    // 304 Not Modified - server says resource hasn't changed.
    const res304 = {
      ok: false,
      status: 304,
      statusText: "Not Modified",
      json: () => Promise.reject(new Error("no body")),
      text: () => Promise.resolve(""),
      headers: new Headers(),
      redirected: false,
      type: "basic",
      url: "",
      clone() { return this; },
      body: null,
      bodyUsed: false,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      blob: () => Promise.resolve(new Blob()),
      formData: () => Promise.resolve(new FormData()),
      bytes: () => Promise.resolve(new Uint8Array()),
    } as unknown as Response;
    fetchMock.mockResolvedValueOnce(res304);

    const second = await apiClient.get("/api/v1/ns");
    expect(second).toEqual(body);
  });

  it("clears ETag cache on mutating requests (POST/PUT/DELETE)", async () => {
    const body = { items: [] };
    const headers = new Headers({ ETag: '"mutate-test"' });
    const res1 = {
      ...jsonResponse(body),
      headers,
    } as unknown as Response;
    fetchMock.mockResolvedValueOnce(res1);

    await apiClient.get("/api/v1/data");

    // Now POST to the same URL - should clear the cached ETag.
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));
    await apiClient.post("/api/v1/data", { body: {} });

    // Next GET should NOT have If-None-Match.
    fetchMock.mockResolvedValueOnce(jsonResponse(body));
    await apiClient.get("/api/v1/data");

    const [, thirdInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    const h = thirdInit.headers as Record<string, string>;
    expect(h["If-None-Match"]).toBeUndefined();
  });
});


// 502 Bad Gateway - no retry

describe("502 handling", () => {
  it("does not retry on 502 Bad Gateway", async () => {
    fetchMock.mockResolvedValue(errorResponse(502, { error: "bad gateway" }, "Bad Gateway"));

    await expect(apiClient.get("/api/v1/pods")).rejects.toThrow();

    // Should only have been called once - no retries.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// Non-JSON 2xx response

describe("non-JSON success response", () => {
  it("returns undefined for non-JSON 2xx response", async () => {
    const res = {
      ok: true,
      status: 200,
      statusText: "OK",
      json: () => Promise.reject(new SyntaxError("Unexpected token")),
      text: () => Promise.resolve("plain text body"),
      headers: new Headers(),
      redirected: false,
      type: "basic",
      url: "",
      clone() { return this; },
      body: null,
      bodyUsed: false,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      blob: () => Promise.resolve(new Blob()),
      formData: () => Promise.resolve(new FormData()),
      bytes: () => Promise.resolve(new Uint8Array()),
    } as unknown as Response;
    fetchMock.mockResolvedValueOnce(res);

    const result = await apiClient.get("/api/v1/version");
    expect(result).toBeUndefined();
  });
});

describe("apiClient.getText", () => {
  const textResponse = (body: string, etag?: string) => new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/plain; charset=utf-8", ...(etag ? { ETag: etag } : {}) },
  });

  it("returns a text/plain body as it is", async () => {
    fetchMock.mockResolvedValueOnce(textResponse("2026-10-05T22:11:50Z starting\nERROR boom\n"));
    await expect(apiClient.getText("/api/v1/namespaces/shop/pods/web-1/log")).resolves.toBe("2026-10-05T22:11:50Z starting\nERROR boom\n");
  });

  it("keeps a one-line log that happens to be JSON as text", async () => {
    fetchMock.mockResolvedValueOnce(textResponse('{"level":"error","msg":"db timeout"}\n'));
    const log = await apiClient.getText("/api/v1/namespaces/shop/pods/web-1/log");
    expect(log).toBe('{"level":"error","msg":"db timeout"}\n');
    expect(typeof log).toBe("string");
  });

  it("answers an empty string for an empty log", async () => {
    fetchMock.mockResolvedValueOnce(textResponse(""));
    await expect(apiClient.getText("/api/v1/namespaces/shop/pods/web-1/log")).resolves.toBe("");
  });

  it("serves the cached text when the server says it hasn't changed", async () => {
    const path = "/api/v1/namespaces/shop/pods/web-1/log?tailLines=7";
    fetchMock.mockResolvedValueOnce(textResponse("one\ntwo\n", 'W/"abc"'));
    await apiClient.getText(path);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 304 }));
    await expect(apiClient.getText(path)).resolves.toBe("one\ntwo\n");
  });
});

// ApiError class

describe("ApiError", () => {
  it("stores status, statusText, and body", () => {
    const err = new ApiError(404, "Not Found", { error: "not_found", message: "resource not found" });
    expect(err.status).toBe(404);
    expect(err.statusText).toBe("Not Found");
    expect(err.body).toEqual({ error: "not_found", message: "resource not found" });
    expect(err.message).toBe("resource not found");
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("ApiError");
  });

  it("extracts structured error fields", () => {
    const err = new ApiError(403, "Forbidden", {
      error: "forbidden",
      message: "access denied",
      requestId: "req-123",
      source: "api/handlers.go:42",
      detail: "RBAC check failed",
    });
    expect(err.errorCode).toBe("forbidden");
    expect(err.requestId).toBe("req-123");
    expect(err.source).toBe("api/handlers.go:42");
    expect(err.detail).toBe("RBAC check failed");
    expect(err.serverMessage).toBe("access denied");
  });

  it("falls back to generic message for unstructured body", () => {
    const err = new ApiError(500, "Internal Server Error", "plain text");
    expect(err.message).toBe("API Error 500: Internal Server Error");
    expect(err.errorCode).toBe("");
    expect(err.requestId).toBe("");
  });

  it("records durationMs from options", () => {
    const err = new ApiError(408, "Timeout", null, { durationMs: 30000 });
    expect(err.durationMs).toBe(30000);
  });

  it("toIssueReport() includes all structured fields", () => {
    const err = new ApiError(403, "Forbidden", {
      error: "forbidden",
      message: "access denied",
      requestId: "req-999",
      source: "handlers.go:42",
      detail: "RBAC check failed",
    }, { durationMs: 150 });
    const report = err.toIssueReport();
    expect(report).toContain("**Status:** 403 Forbidden");
    expect(report).toContain("**Error:** forbidden");
    expect(report).toContain("**Request ID:** `req-999`");
    expect(report).toContain("**Source:** `handlers.go:42`");
    expect(report).toContain("**Detail:** RBAC check failed");
    expect(report).toContain("**Duration:** 150ms");
  });

  it("toIssueReport() omits optional fields when absent", () => {
    const err = new ApiError(500, "ISE", { error: "internal", message: "fail" });
    const report = err.toIssueReport();
    expect(report).not.toContain("Request ID");
    expect(report).not.toContain("Source");
    expect(report).not.toContain("Detail");
    expect(report).not.toContain("Duration");
    expect(report).toContain("**Status:** 500 ISE");
  });
});

// Read-only mark

describe("read-only mark", () => {
  afterEach(() => {
    appStoreState.currentContext = "";
    appStoreState.clusterMarks = {};
  });

  it("asks the server to refuse changes to a cluster marked read-only, but not to KubeGlass", async () => {
    appStoreState.currentContext = "prod-eu";
    appStoreState.clusterMarks = { "prod-eu": { readOnly: true } };
    fetchMock.mockResolvedValue(jsonResponse({ ok: true }));

    await apiClient.delete("/api/v1/namespaces/shop/pods/web");
    await apiClient.delete("/api/v1/connect/clusters/old");

    const sent = fetchMock.mock.calls.map(([, init]) => (init as RequestInit).headers as Record<string, string>);
    expect(sent[0]!["X-KubeGlass-Read-Only"]).toBe("1");
    expect(sent[1]!["X-KubeGlass-Read-Only"]).toBeUndefined();
  });

  it("sends nothing for a cluster without the mark", async () => {
    appStoreState.currentContext = "dev";
    appStoreState.clusterMarks = { "prod-eu": { readOnly: true } };
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiClient.delete("/api/v1/namespaces/shop/pods/web");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)["X-KubeGlass-Read-Only"]).toBeUndefined();
  });
});

// Impersonation headers

describe("impersonation headers", () => {
  afterEach(() => {
    appStoreState.impersonation = null;
  });

  it("sends impersonation headers when impersonation is active", async () => {
    appStoreState.impersonation = { user: "admin", groups: ["devs", "ops"] };
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiClient.get("/test");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Impersonate-User"]).toBe("admin");
    expect(headers["X-Impersonate-Group"]).toBe("devs,ops");
  });

  it("omits X-Impersonate-Group when groups array is empty", async () => {
    appStoreState.impersonation = { user: "viewer", groups: [] };
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiClient.get("/test");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Impersonate-User"]).toBe("viewer");
    expect(headers["X-Impersonate-Group"]).toBeUndefined();
  });

  it("omits impersonation headers when impersonation is null", async () => {
    appStoreState.impersonation = null;
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiClient.get("/test");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Impersonate-User"]).toBeUndefined();
    expect(headers["X-Impersonate-Group"]).toBeUndefined();
  });
});

// Names a header can't carry as they are

describe("names a header can't carry as they are", () => {
  afterEach(() => {
    appStoreState.impersonation = null;
    appStoreState.currentContext = "";
    appStoreState.contextConfirmed = false;
  });

  const sentHeaders = () => {
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    return init.headers as Record<string, string>;
  };

  // Browsers send only Latin-1 in a header and refuse anything else, so a
  // tab on a cluster called 本番 couldn't make a single request.
  it("encodes the tab's cluster when it is outside printable ASCII", async () => {
    appStoreState.currentContext = "本番";
    appStoreState.contextConfirmed = true;
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiClient.get("/api/v1/namespaces");

    const headers = sentHeaders();
    expect(headers["X-KubeGlass-Context"]).toBe("UTF-8''%E6%9C%AC%E7%95%AA");
    expect(() => new Headers(headers)).not.toThrow();
  });

  // A Latin-1 letter goes as one byte, which the server would read as
  // another name than the kubeconfig's UTF-8.
  it("encodes a row's cluster with a letter outside ASCII", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiClient.get("/api/v1/namespaces/shop/pods", { cluster: "café-prod" });

    expect(sentHeaders()["X-KubeGlass-Cluster"]).toBe("UTF-8''caf%C3%A9-prod");
  });

  it("sends a name in printable ASCII as it is", async () => {
    appStoreState.currentContext = "arn:aws:eks:us-east-1:123456789012:cluster/prod";
    appStoreState.contextConfirmed = true;
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiClient.get("/api/v1/namespaces/shop/pods", { cluster: "my cluster+1" });

    const headers = sentHeaders();
    expect(headers["X-KubeGlass-Context"]).toBe("arn:aws:eks:us-east-1:123456789012:cluster/prod");
    expect(headers["X-KubeGlass-Cluster"]).toBe("my cluster+1");
  });

  // HTTP drops the spaces at a header's ends, and a name that starts like
  // an encoded one would be decoded.
  it("encodes a name with spaces at its ends, or that starts like an encoded one", async () => {
    appStoreState.currentContext = " prod ";
    appStoreState.contextConfirmed = true;
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiClient.get("/api/v1/namespaces/shop/pods", { cluster: "utf-8''x" });

    const headers = sentHeaders();
    expect(headers["X-KubeGlass-Context"]).toBe("UTF-8''%20prod%20");
    expect(headers["X-KubeGlass-Cluster"]).toBe("UTF-8''utf-8%27%27x");
  });

  // Act As takes names from an identity provider, and a group can have a
  // comma in it, which separates the groups.
  it("encodes the user and groups to act as when they need it", async () => {
    appStoreState.impersonation = { user: "山田", groups: ["dev,ops", "開発"] };
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiClient.get("/api/v1/namespaces");

    const headers = sentHeaders();
    expect(headers["X-Impersonate-User"]).toBe("UTF-8''%E5%B1%B1%E7%94%B0");
    expect(headers["X-Impersonate-Group"]).toBe("UTF-8''dev%2Cops,%E9%96%8B%E7%99%BA");
    expect(() => new Headers(headers)).not.toThrow();
  });

  // A URL carries any name, but the server splits asGroup on commas as it
  // does the header, so a group with one in it goes encoded there too.
  it("encodes a socket's group only when it has a comma in it", async () => {
    appStoreState.impersonation = { user: "山田", groups: ["dev,ops", "開発"] };
    const { addActAsParams } = await import("@/lib/api");

    const params = addActAsParams(new URLSearchParams());

    expect(params.get("as")).toBe("山田");
    expect(params.getAll("asGroup")).toEqual(["UTF-8''dev%2Cops", "開発"]);
  });
});

// AbortSignal.any fallback

describe("AbortSignal.any fallback", () => {
  it("uses fallback linked controller when AbortSignal.any is not available", async () => {
    // Temporarily remove AbortSignal.any to trigger fallback branch
    const original = AbortSignal.any;
    (AbortSignal as { any?: unknown }).any = undefined;

    const controller = new AbortController();
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    await apiClient.get("/test", { signal: controller.signal });

    // Verify fetch was called with a signal (the linked controller's signal)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeTruthy();
    expect(init.signal).not.toBe(controller.signal); // Should be the linked controller's signal

    // Restore
    AbortSignal.any = original;
  });

  it("fallback aborts when caller signal aborts", async () => {
    const original = AbortSignal.any;
    (AbortSignal as { any?: unknown }).any = undefined;

    const controller = new AbortController();
    fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        // Abort the caller
        controller.abort();
      });
    });

    await expect(apiClient.get("/test", { signal: controller.signal })).rejects.toThrow();

    AbortSignal.any = original;
  });
});

// 401 toast throttle

describe("401 toast throttle", () => {
  it("suppresses duplicate session-expired toast within throttle window", async () => {
    const { kubeToast } = await import("@/components/notifications/Toast");

    fetchMock
      .mockResolvedValueOnce(errorResponse(401, { error: "unauthorized", message: "expired" }, "Unauthorized"))
      .mockResolvedValueOnce(errorResponse(401, { error: "unauthorized", message: "expired" }, "Unauthorized"));

    await expect(apiClient.get("/a")).rejects.toThrow();
    await expect(apiClient.get("/b")).rejects.toThrow();

    // Toast should have fired only once (throttled)
    expect((kubeToast.error as Mock).mock.calls.length).toBeLessThanOrEqual(1);
  });
});

describe("the tab's cluster", () => {
  afterEach(() => {
    appStoreState.currentContext = "";
    appStoreState.contextConfirmed = false;
    appStoreState.isSwitchingContext = false;
    appStoreState.switchingContextName = "";
  });
  const sentHeaders = (i: number) => (fetchMock.mock.calls[i] as [string, RequestInit])[1].headers as Record<string, string>;

  it("is named on every request once the server has confirmed it, as sockets name it", async () => {
    appStoreState.currentContext = "staging";
    fetchMock.mockResolvedValue(jsonResponse({}));

    await apiClient.get("/api/v1/namespaces/shop/pods");
    appStoreState.contextConfirmed = true;
    await apiClient.delete("/api/v1/namespaces/shop/pods/web");
    await apiClient.delete("/api/v1/namespaces/shop/pods/web", { cluster: "prod-eu" });

    expect(sentHeaders(0)["X-KubeGlass-Context"]).toBeUndefined();
    expect(sentHeaders(1)["X-KubeGlass-Context"]).toBe("staging");
    expect(sentHeaders(2)["X-KubeGlass-Context"]).toBe("staging");
  });

  // Opened with ?ctx=colima after a page of another cluster, the Helm list
  // went to the cluster being left, before the session had moved.
  it("sends a read made during a switch to the cluster switched to, and nothing else", async () => {
    appStoreState.currentContext = "test-limited";
    appStoreState.contextConfirmed = true;
    appStoreState.isSwitchingContext = true;
    appStoreState.switchingContextName = "colima";
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({})));

    await apiClient.get("/api/v1/helm/releases");
    await apiClient.getText("/api/v1/namespaces/shop/pods/crashy/log?tailLines=40");
    await apiClient.get("/api/v1/contexts");
    await apiClient.get("/api/v1/settings");
    await apiClient.delete("/api/v1/namespaces/shop/pods/web");
    await apiClient.get("/api/v1/helm/releases", { cluster: "eu" });

    expect([0, 1, 2, 3, 4, 5].map((i) => sentHeaders(i)["X-KubeGlass-Cluster"])).toEqual(["colima", "colima", undefined, undefined, undefined, "eu"]);
    // Until the server confirms the new cluster, no request says which one the tab shows.
    expect(sentHeaders(0)["X-KubeGlass-Context"]).toBeUndefined();
  });

  it("moves to the session's cluster when the server says the session is on another", async () => {
    appStoreState.currentContext = "staging";
    appStoreState.contextConfirmed = true;
    const heard = vi.fn();
    const listener = (e: Event) => heard((e as CustomEvent<string>).detail);
    window.addEventListener(SESSION_CONTEXT_EVENT, listener);
    try {
      fetchMock.mockResolvedValueOnce(errorResponse(409, { error: "context_mismatch", message: "This tab shows staging, but its session is on prod.", context: "prod" }, "Conflict"));
      await expect(apiClient.delete("/api/v1/namespaces/shop/pods/web")).rejects.toMatchObject({ status: 409 });
      expect(heard).toHaveBeenCalledWith("prod");
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Other conflicts are the caller's.
      heard.mockClear();
      fetchMock.mockResolvedValueOnce(errorResponse(409, { error: "already_reverted", message: "This change was already undone." }, "Conflict"));
      await expect(apiClient.post("/api/v1/namespaces/shop/deployments/web/revert?change=1")).rejects.toMatchObject({ status: 409 });
      expect(heard).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(SESSION_CONTEXT_EVENT, listener);
    }
  });
});

describe("a request for another cluster", () => {
  afterEach(() => {
    appStoreState.currentContext = "";
    appStoreState.clusterMarks = {};
  });

  it("names the cluster, and carries that cluster's read-only mark, not the current one's", async () => {
    appStoreState.currentContext = "lab";
    appStoreState.clusterMarks = { "prod-eu": { readOnly: true } };
    fetchMock.mockResolvedValue(jsonResponse({}));

    await apiClient.delete("/api/v1/namespaces/shop/pods/web-1", { cluster: "prod-eu" });
    const h = (fetchMock.mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(h["X-KubeGlass-Cluster"]).toBe("prod-eu");
    expect(h["X-KubeGlass-Read-Only"]).toBe("1");

    await apiClient.delete("/api/v1/namespaces/shop/pods/web-1");
    const own = (fetchMock.mock.calls[1] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(own["X-KubeGlass-Cluster"]).toBeUndefined();
    expect(own["X-KubeGlass-Read-Only"]).toBeUndefined();
  });

  it("keeps each cluster's answers apart in the ETag cache", async () => {
    const tagged = (etag: string) => ({ ...jsonResponse({ items: [] }), headers: new Headers({ ETag: etag }) }) as unknown as Response;
    fetchMock.mockResolvedValueOnce(tagged('"here"')).mockResolvedValueOnce(tagged('"there"')).mockResolvedValue(jsonResponse({}));
    await apiClient.get("/api/v1/objects/_core/v1/pods");
    await apiClient.get("/api/v1/objects/_core/v1/pods", { cluster: "prod-eu" });
    await apiClient.get("/api/v1/objects/_core/v1/pods", { cluster: "prod-eu" });
    await apiClient.get("/api/v1/objects/_core/v1/pods");
    const sent = fetchMock.mock.calls.map((c) => ((c as [string, RequestInit])[1].headers as Record<string, string>)["If-None-Match"]);
    expect(sent).toEqual([undefined, undefined, '"there"', '"here"']);
  });
});
