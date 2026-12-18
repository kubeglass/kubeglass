// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it, vi } from "vitest";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get }, isDemoMode: () => false }));

import { ApiError } from "@/lib/api";

import { getInNamespace } from "../per-namespace";

const problems = (ns: string) => `/api/v1/problems?namespace=${encodeURIComponent(ns)}`;

afterEach(() => get.mockReset());

describe("getInNamespace", () => {
  // 50 allowed namespaces made the Overview send a request per namespace for every list.
  it("sends the namespaces asked for at once as one request, and answers each with its own", async () => {
    get.mockResolvedValue({ data: [
      { namespace: "shop", status: 200, body: { data: ["shop/web"] } },
      { namespace: "kube-system", status: 403, body: { error: "forbidden", message: "pods is forbidden" } },
      { namespace: "blog", status: 500, body: { error: "internal_error", message: "boom" }, retryAfter: "2" },
    ] });
    const asked = ["shop", "kube-system", "blog"].map((ns) => getInNamespace(problems, ns, { cluster: "prod" }));
    const [shop, system, blog] = await Promise.allSettled(asked);
    expect(get).toHaveBeenCalledOnce();
    const [path, opts] = get.mock.calls[0]!;
    const q = new URL(path as string, "http://x").searchParams;
    expect(new URL(path as string, "http://x").pathname).toBe("/api/v1/per-namespace");
    expect(q.get("path")).toBe("/api/v1/problems?namespace={namespace}");
    expect(q.get("namespaces")).toBe("shop,kube-system,blog");
    expect(opts).toEqual({ cluster: "prod" });
    expect(shop).toEqual({ status: "fulfilled", value: { data: ["shop/web"] } });
    expect(system).toMatchObject({ status: "rejected", reason: { status: 403, serverMessage: "pods is forbidden" } });
    expect((system as PromiseRejectedResult).reason).toBeInstanceOf(ApiError);
    expect(blog).toMatchObject({ status: "rejected", reason: { status: 500, retryAfterMs: 2000 } });
  });

  it("asks for one namespace on its own, and for one too large to go with the others", async () => {
    get.mockImplementation(async (path: string) => (path.startsWith("/api/v1/per-namespace")
      ? { data: [{ namespace: "a", status: 200, body: "a" }, { namespace: "b", status: 413, body: { error: "answer_too_large" } }] }
      : `alone ${path}`));
    await expect(getInNamespace(problems, "solo")).resolves.toBe("alone /api/v1/problems?namespace=solo");
    const [a, b] = await Promise.all([getInNamespace(problems, "a"), getInNamespace(problems, "b")]);
    expect([a, b]).toEqual(["a", "alone /api/v1/problems?namespace=b"]);
  });

  // Each namespace counts against the rate limit: the ones it held back are asked for again once it lets them.
  it("asks again, after its wait, for the namespaces the rate limit held back", async () => {
    vi.useFakeTimers();
    try {
      get.mockImplementation(async (path: string) => {
        // One namespace goes on its own.
        if (!path.startsWith("/api/v1/per-namespace")) return new URL(path, "http://x").searchParams.get("namespace");
        const asked = new URL(path, "http://x").searchParams.get("namespaces")!.split(",");
        return { data: asked.map((namespace) => (namespace === "c" && get.mock.calls.length === 1
          ? { namespace, status: 429, body: { error: "rate_limited", message: "rate limit exceeded" }, retryAfter: "2" }
          : { namespace, status: 200, body: namespace })) };
      });
      const all = Promise.all(["a", "b", "c"].map((ns) => getInNamespace(problems, ns)));
      await vi.advanceTimersByTimeAsync(10);
      expect(get).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(2_100);
      expect(get).toHaveBeenCalledTimes(2);
      await expect(all).resolves.toEqual(["a", "b", "c"]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Asked three times, a second apart, the namespaces a busy bucket held back gave up after 2 s: lists of 50 namespaces lost 16 to 44.
  it("keeps asking for a namespace the rate limit holds back until its waits add up to 30 s, then says the limit was why", async () => {
    vi.useFakeTimers();
    try {
      const refused = (namespace: string) => ({ namespace, status: 429, body: { error: "rate_limited", message: "rate limit exceeded" }, retryAfter: "2" });
      get.mockImplementation(async (path: string) => {
        const asked = new URL(path, "http://x").searchParams.get("namespaces")!.split(",");
        // b gets through on the 8th try, 14 s on; c and d never do.
        return { data: asked.map((namespace) => (namespace === "a" || (namespace === "b" && get.mock.calls.length >= 8) ? { namespace, status: 200, body: namespace } : refused(namespace))) };
      });
      const [a, b, c, d] = ["a", "b", "c", "d"].map((ns) => getInNamespace(problems, ns));
      const late = Promise.allSettled([c!, d!]);
      let settled = false;
      void late.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(a).resolves.toBe("a");
      await expect(b).resolves.toBe("b");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      const [gaveUp] = await late;
      expect(gaveUp).toMatchObject({ status: "rejected", reason: { status: 429, errorCode: "rate_limited" } });
      // 2 s each: 15 waits make 30 s.
      expect(get.mock.calls.length).toBe(16);
    } finally {
      vi.useRealTimers();
    }
  });

  // One namespace past the request's deadline lost every namespace's answer; now it is its own 504, asked for again alone.
  // The ones that never started (503) go together again: each alone, 90 of them for each list were the flood the route replaced.
  it("asks for a namespace on its own when the request's deadline left it running, and again with the others for those it never started", async () => {
    let sent = 0;
    get.mockImplementation(async (path: string) => {
      if (!path.startsWith("/api/v1/per-namespace")) return `alone ${new URL(path, "http://x").searchParams.get("namespace")}`;
      const asked = new URL(path, "http://x").searchParams.get("namespaces")!.split(",");
      sent++;
      if (sent === 1) {
        return { data: [
          { namespace: "a", status: 200, body: "a" },
          { namespace: "slow", status: 504, body: { error: "timeout", message: "didn't come in time" } },
          ...["late", "later", "last"].map((namespace) => ({ namespace, status: 503, body: { error: "request_timeout", message: "the request ended before its turn" } })),
        ] };
      }
      // Late again: then on its own.
      return { data: asked.map((namespace) => (namespace === "last"
        ? { namespace, status: 503, body: { error: "request_timeout", message: "the request ended before its turn" } }
        : { namespace, status: 200, body: `${namespace} again` })) };
    });
    const all = await Promise.all(["a", "slow", "late", "later", "last"].map((ns) => getInNamespace(problems, ns)));
    expect(all).toEqual(["a", "alone slow", "late again", "later again", "alone last"]);
    const batches = get.mock.calls.map(([path]) => new URL(path as string, "http://x").searchParams.get("namespaces")).filter(Boolean);
    expect(batches).toEqual(["a,slow,late,later,last", "late,later,last"]);
    expect(get).toHaveBeenCalledTimes(4);
  });

  // 100 namespaces in one request at about 0.2 s each, 8 at a time, ran past its deadline on a far-away cluster.
  it("names at most 25 namespaces in one request", async () => {
    get.mockImplementation(async (path: string) => ({ data: new URL(path, "http://x").searchParams.get("namespaces")!.split(",").map((namespace) => ({ namespace, status: 200, body: namespace })) }));
    const names = Array.from({ length: 60 }, (_, i) => `ns-${i}`);
    await expect(Promise.all(names.map((ns) => getInNamespace(problems, ns)))).resolves.toEqual(names);
    expect(get.mock.calls.map(([path]) => new URL(path as string, "http://x").searchParams.get("namespaces")!.split(",").length)).toEqual([25, 25, 10]);
  });

  // The whole request refused by the rate limit, as the Overview's first lists can be: again after its wait.
  it("sends a request the rate limit refused again after its wait", async () => {
    vi.useFakeTimers();
    try {
      get.mockRejectedValueOnce(new ApiError(429, "Too Many Requests", { error: "rate_limited", message: "rate limit exceeded" }, { retryAfterMs: 1000 }));
      get.mockResolvedValueOnce({ data: [{ namespace: "a", status: 200, body: "a" }, { namespace: "b", status: 200, body: "b" }] });
      const both = Promise.all([getInNamespace(problems, "a"), getInNamespace(problems, "b")]);
      await vi.advanceTimersByTimeAsync(10);
      expect(get).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(both).resolves.toEqual(["a", "b"]);
      expect(get).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // A long namespaces= that a proxy refuses (414) failed every namespace.
  it("splits a request a proxy finds too long, until it goes", async () => {
    get.mockImplementation(async (path: string) => {
      const asked = new URL(path, "http://x").searchParams.get("namespaces")?.split(",") ?? [];
      if (asked.length > 2) throw new ApiError(414, "URI Too Long", "");
      return path.startsWith("/api/v1/per-namespace") ? { data: asked.map((namespace) => ({ namespace, status: 200, body: namespace })) } : "alone";
    });
    const all = await Promise.all(["a", "b", "c", "d", "e"].map((ns) => getInNamespace(problems, ns)));
    expect(all).toEqual(["a", "b", "alone", "d", "e"]);
  });

  // Leaving the page left the batched request running.
  it("stops the request once every namespace it asks for is no longer wanted", async () => {
    let seen: AbortSignal | undefined;
    get.mockImplementation((_path: string, opts: { signal?: AbortSignal }) => {
      seen = opts.signal;
      return new Promise(() => {});
    });
    const [one, two] = [new AbortController(), new AbortController()];
    const asked = [getInNamespace(problems, "a", { signal: one.signal }), getInNamespace(problems, "b", { signal: two.signal })];
    await new Promise((r) => setTimeout(r, 20));
    expect(seen?.aborted).toBe(false);
    one.abort();
    expect(seen?.aborted).toBe(false);
    two.abort();
    expect(seen?.aborted).toBe(true);
    await expect(Promise.allSettled(asked)).resolves.toMatchObject([{ status: "rejected" }, { status: "rejected" }]);
  });

  it("keeps lists and clusters apart, and asks a server without the route for each namespace", async () => {
    get.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/v1/per-namespace")) throw new ApiError(404, "Not Found", { error: "not_found", message: "no route" });
      return path;
    });
    const pods = (ns: string) => `/api/v1/namespaces/${ns}/pods`;
    const all = await Promise.all([getInNamespace(problems, "a"), getInNamespace(problems, "b"), getInNamespace(pods, "a"), getInNamespace(problems, "a", { cluster: "eu" })]);
    expect(all).toEqual(["/api/v1/problems?namespace=a", "/api/v1/problems?namespace=b", "/api/v1/namespaces/a/pods", "/api/v1/problems?namespace=a"]);
    expect(get.mock.calls.filter(([path]) => (path as string).startsWith("/api/v1/per-namespace"))).toHaveLength(1);
  });
});
