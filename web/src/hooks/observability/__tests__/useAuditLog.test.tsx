// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { retryUpTo } from "@/hooks/kube-query/polling";
import { ApiError } from "@/lib/api";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get } }));

import { useAuditEvents } from "../useAuditLog";

interface Params { params: Record<string, string> }

const event = (seq: number) => ({ seq, timestamp: "2026-10-15T10:00:00Z", UserID: "jane", Action: "scale", Resource: "deployments", Result: "success" });

/** A log of events 1 to newest, answered as the server pages it, two at a time. */
function serve(log: { newest: number }) {
  get.mockImplementation(async (_path: string, { params }: Params) => {
    const before = Number(params.before ?? log.newest + 1);
    const matching = Array.from({ length: before - 1 }, (_, i) => event(i + 1));
    return { events: matching.slice(-2), total: matching.length };
  });
}

const asked = () => get.mock.calls.map((c) => (c[1] as Params).params.before ?? "newest");

describe("useAuditEvents", () => {
  beforeEach(() => {
    get.mockReset();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // After Show older, a refresh asks for the newest events only: the older
  // pages don't change, and asking for each of them again every 15 seconds
  // made each refresh one request more per page shown.
  it("refreshes the newest page only, and keeps the older pages and the events between", async () => {
    const log = { newest: 6 };
    serve(log);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useAuditEvents({ limit: 2 }), { wrapper });
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(1));
    await act(() => result.current.fetchNextPage());
    await act(() => result.current.fetchNextPage());
    expect(asked()).toEqual(["newest", "5", "3"]);
    const seqs = () => result.current.data!.pages.flatMap((p) => p.events.map((e) => e.seq)).sort((a, b) => a - b);
    await waitFor(() => expect(seqs()).toEqual([1, 2, 3, 4, 5, 6]));

    // Two more events: the newest two are 7 and 8, and 5 and 6 left the newest page.
    log.newest = 8;
    get.mockClear();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await waitFor(() => expect(seqs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(asked()).toEqual(["newest"]);
    expect(result.current.data!.pages[0]!.total).toBe(8);
    expect(result.current.hasNextPage).toBe(false);
  });

  // KubeGlass started again: the log, and its sequence numbers, start over.
  it("starts over from the newest page when the log did", async () => {
    const log = { newest: 6 };
    serve(log);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useAuditEvents({ limit: 2 }), { wrapper });
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(1));
    await act(() => result.current.fetchNextPage());
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));
    log.newest = 3;
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await waitFor(() => expect(result.current.data!.pages[0]!.events.map((e) => e.seq)).toEqual([2, 3]));
    expect(result.current.data!.pages.flatMap((p) => p.events.map((e) => e.seq))).toEqual([2, 3, 1]);
  });

  // A tab in the background polls nothing: when it comes back, the log may
  // have started again and grown past where it was. The answer says when
  // the log started, which tells the two logs apart.
  describe("tells a log that started again from the one before by when it started", () => {
    const bootEvent = (seq: number, boot: string) => ({ ...event(seq), UserID: boot });
    function serveBoot(log: { newest: number; boot: string }) {
      get.mockImplementation(async (_path: string, { params }: Params) => {
        const before = Number(params.before ?? log.newest + 1);
        const matching = Array.from({ length: before - 1 }, (_, i) => bootEvent(i + 1, log.boot));
        return { events: matching.slice(-2), total: matching.length, logStart: log.boot };
      });
    }
    for (const newest of [9, 6]) {
      it(`with the new log at ${newest} events`, async () => {
        const log = { newest: 6, boot: "2026-10-15T09:00:00Z" };
        serveBoot(log);
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => useAuditEvents({ limit: 2 }), { wrapper });
        await waitFor(() => expect(result.current.data?.pages).toHaveLength(1));
        await act(() => result.current.fetchNextPage());
        await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));
        // KubeGlass restarted and recorded events since, while the tab slept.
        Object.assign(log, { newest, boot: "2026-10-15T11:00:00Z" });
        await act(() => vi.advanceTimersByTimeAsync(15_000));
        await waitFor(() => expect(result.current.data!.pages[0]!.events.at(-1)!.UserID).toBe(log.boot));
        const shown = result.current.data!.pages.flatMap((p) => p.events.map((e) => `${e.UserID === log.boot ? "new" : "old"}:${e.seq}`));
        expect(shown).toEqual([`new:${newest - 1}`, `new:${newest}`, `new:${newest - 3}`, `new:${newest - 2}`]);
      });
    }
  });
});

// The Audit log is for admins: a refusal doesn't change in 15 seconds, and
// was asked three times a load and again at each refresh.
describe("useAuditEvents refused", () => {
  async function failWith(error: Error) {
    get.mockReset().mockRejectedValue(error);
    // As main.tsx sets it, without the wait between tries.
    const client = new QueryClient({ defaultOptions: { queries: { retry: retryUpTo(2), retryDelay: 0 } } });
    renderHook(() => useAuditEvents({ limit: 200 }), { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children) });
    const query = () => client.getQueryCache().getAll()[0]!;
    await waitFor(() => expect(query().state.status).toBe("error"));
    const interval = query().observers[0]!.options.refetchInterval;
    return { asked: get.mock.calls.length, interval: typeof interval === "function" ? interval(query()) : interval };
  }

  it("asks once, and stops refreshing", async () => {
    const { asked, interval } = await failWith(new ApiError(403, "Forbidden", { error: "forbidden", message: "Only an admin may read the audit log" }));
    expect(asked).toBe(1);
    expect(interval).toBe(false);
  });

  it("tries again once when the server fails, and keeps refreshing", async () => {
    const { asked, interval } = await failWith(new ApiError(500, "Internal Server Error", { error: "internal", message: "the audit log couldn't be read" }));
    expect(asked).toBe(2);
    expect(interval).toBe(15_000);
  });
});
