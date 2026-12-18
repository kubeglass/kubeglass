// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tests for useLogStream: one WebSocket per source, lines merged in time
 * order, reconnects that ask for what was missed, the errors the server
 * reports, and the status each source shows.
 */

import { act, cleanup as rtlCleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({
  addActAsParams: (p: URLSearchParams) => p,
  isDemoMode: () => false,
}));

import { getSessionId } from "@/lib/sessionInterceptor";
import { SESSION_CONTEXT_EVENT } from "@/lib/ws-url";
import { useAppStore } from "@/stores/appStore";

import { classifyLogError, type LogSource, mergeByTime, type StreamLogEntry, useLogStream, withinText } from "../observability/useLogStream";

type Handler<E> = ((ev: E) => void) | null;

class MockWebSocket {
  url: string;
  onopen: Handler<Event> = null;
  onclose: Handler<{ code: number; reason?: string }> = null;
  onmessage: Handler<{ data: string }> = null;
  onerror: Handler<Event> = null;
  close = vi.fn();
  constructor(url: string) {
    this.url = url;
    sockets.push(this);
  }
}

let sockets: MockWebSocket[] = [];
vi.stubGlobal("WebSocket", MockWebSocket);
const rAF = (cb: FrameRequestCallback) => { cb(0); return 0; };
vi.stubGlobal("requestAnimationFrame", rAF);

const params = (ws: MockWebSocket) => new URL(ws.url).searchParams;
const open = (ws = sockets.at(-1)!) => act(() => { ws.onopen?.(new Event("open")); });
const close = (code: number, ws = sockets.at(-1)!, reason = "") => act(() => { ws.onclose?.({ code, reason }); });
const send = (ws: MockWebSocket, msg: unknown) => act(() => { ws.onmessage?.({ data: JSON.stringify(msg) }); });
const line = (text: string, timestamp: string, extra: Record<string, unknown> = {}) => ({
  type: "log_stream",
  payload: JSON.stringify({ line: text, timestamp, level: "UNKNOWN", isJSON: false, podName: "web-1", containerName: "app", ...extra }),
});
const settle = () => act(async () => { vi.advanceTimersByTime(200); });

const one: LogSource[] = [{ pods: "web-1", container: "app", follow: true }];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  globalThis.requestAnimationFrame = rAF;
  sockets = [];
});

afterEach(() => {
  rtlCleanup();
  vi.useRealTimers();
});

describe("connecting", () => {
  it("opens one socket per source with its pods, container and options", async () => {
    renderHook(() => useLogStream({
      namespace: "shop",
      sources: [{ pods: "web-1", container: "app", follow: true }, { pods: "web-1", container: "proxy", follow: false }],
      tailLines: 100,
      sinceTime: "2026-10-05T22:00:00.000Z",
    }));
    await settle();
    expect(sockets).toHaveLength(2);
    expect(Object.fromEntries(params(sockets[0]!))).toMatchObject({ namespace: "shop", pod: "web-1", container: "app", follow: "true", tailLines: "100", sinceTime: "2026-10-05T22:00:00.000Z" });
    expect(Object.fromEntries(params(sockets[1]!))).toMatchObject({ container: "proxy", follow: "false" });
  });

  it("asks for the whole log as -1 and for the previous run", async () => {
    renderHook(() => useLogStream({ namespace: "shop", sources: [{ pods: "web-1", follow: false }], tailLines: 0, previous: true }));
    await settle();
    expect(params(sockets[0]!).get("tailLines")).toBe("-1");
    expect(params(sockets[0]!).get("previous")).toBe("true");
  });

  it("opens nothing while disabled or without sources", async () => {
    renderHook(() => useLogStream({ namespace: "shop", sources: one, enabled: false }));
    renderHook(() => useLogStream({ namespace: "shop", sources: [] }));
    await settle();
    expect(sockets).toHaveLength(0);
  });

  it("does not reconnect when the parent passes equal sources again", async () => {
    const { rerender } = renderHook(({ s }) => useLogStream({ namespace: "shop", sources: s }), { initialProps: { s: [...one] } });
    await settle();
    rerender({ s: [{ ...one[0]! }] });
    await settle();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.close).not.toHaveBeenCalled();
  });

  it("reports connecting, then open", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    expect(result.current.statuses[0]).toMatchObject({ phase: "connecting", answered: false });
    open();
    expect(result.current.statuses[0]).toMatchObject({ phase: "open", answered: false });
  });
});

describe("lines", () => {
  it("parses entries, keeps the container's text and derives the level the line declares", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    send(sockets[0]!, line("INFO request ok, 0 errors", "2026-10-05T22:11:50.100Z"));
    send(sockets[0]!, line('{"level":"warn","msg":"slow"}', "2026-10-05T22:11:50.200Z", { isJSON: true, structured: { level: "warn", msg: "slow" } }));
    send(sockets[0]!, line("listening on :8080", "2026-10-05T22:11:50.300Z"));
    const logs = result.current.logs;
    expect(logs.map((l) => [l.message, l.level, l.levelKnown])).toEqual([
      ["INFO request ok, 0 errors", "INFO", true],
      ['{"level":"warn","msg":"slow"}', "WARN", true],
      ["listening on :8080", "INFO", false],
    ]);
    expect(logs[0]).toMatchObject({ podName: "web-1", containerName: "app", at: Date.parse("2026-10-05T22:11:50.100Z") });
    expect(result.current.statuses[0]!.answered).toBe(true);
  });

  // zap with a colored level, as a container with a TTY writes it.
  it("reads the level of a line with color codes, and keeps its text plain with the colors apart", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    send(sockets[0]!, line("2026-10-05T22:11:50Z\t\x1b[31mERROR\x1b[0m\tpayment failed", "2026-10-05T22:11:50.100Z"));
    expect(result.current.logs[0]).toMatchObject({ message: "2026-10-05T22:11:50Z\tERROR\tpayment failed", level: "ERROR", levelKnown: true, spans: [{ start: 21, end: 26, color: "red" }] });
  });

  it("merges two containers' lines in the order they were written", async () => {
    const { result } = renderHook(() => useLogStream({
      namespace: "shop",
      sources: [{ pods: "web-1", container: "app", follow: true }, { pods: "web-1", container: "proxy", follow: true }],
    }));
    await settle();
    const [app, proxy] = sockets;
    open(app);
    open(proxy);
    // Each container's history arrives in a burst, the proxy's after the app's.
    send(app!, line("app 1", "2026-10-05T22:00:01Z"));
    send(app!, line("app 3", "2026-10-05T22:00:03Z"));
    send(proxy!, line("proxy 2", "2026-10-05T22:00:02Z", { containerName: "proxy" }));
    send(proxy!, line("proxy 4", "2026-10-05T22:00:04Z", { containerName: "proxy" }));
    send(app!, line("app 5", "2026-10-05T22:00:05Z"));
    expect(result.current.logs.map((l) => l.message)).toEqual(["app 1", "proxy 2", "app 3", "proxy 4", "app 5"]);
  });

  it("keeps the note of a line the server cut", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    send(sockets[0]!, line("x".repeat(100), "2026-10-05T22:11:50.100Z", { cut: { kept: 100, full: 400_000 } }));
    send(sockets[0]!, line("after", "2026-10-05T22:11:50.200Z"));
    expect(result.current.logs.map((l) => [l.message.length, l.cut])).toEqual([[100, { kept: 100, full: 400_000 }], [5, undefined]]);
  });

  it("keeps the newest maxLines", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one, maxLines: 2 }));
    await settle();
    open();
    for (const [i, s] of ["a", "b", "c"].entries()) send(sockets[0]!, line(s, `2026-10-05T22:00:0${i}Z`));
    expect(result.current.logs.map((l) => l.message)).toEqual(["b", "c"]);
  });
});

describe("reconnecting", () => {
  it("asks for lines since the last one after the server ends the stream, and shows each line once", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: [{ pods: "crashy", follow: true }], tailLines: 50 }));
    await settle();
    open();
    const run = ["2026-10-03T20:15:06.204774177Z", "2026-10-03T20:15:06.204791304Z"];
    send(sockets[0]!, line("fatal: cannot connect to db", run[0]!, { podName: "crashy" }));
    send(sockets[0]!, line("starting", run[1]!, { podName: "crashy" }));
    // The container exits; the server ends the stream with 1001.
    close(1001);
    expect(result.current.statuses[0]).toMatchObject({ phase: "retrying", lost: false });
    await act(async () => { vi.advanceTimersByTime(2_000); });
    const again = params(sockets.at(-1)!);
    expect(again.get("tailLines")).toBe("-1");
    expect(again.get("sinceTime")).toBe("2026-10-03T20:15:06.204Z");
    open();
    // The server's second-granular sinceTime sends the same lines again, then a new one.
    send(sockets.at(-1)!, line("fatal: cannot connect to db", run[0]!, { podName: "crashy" }));
    send(sockets.at(-1)!, line("starting", run[1]!, { podName: "crashy" }));
    send(sockets.at(-1)!, line("starting", "2026-10-03T20:15:21.000000001Z", { podName: "crashy" }));
    expect(result.current.logs.map((l) => l.message)).toEqual(["fatal: cannot connect to db", "starting", "starting"]);
  });

  it("keeps the lines and the streams that stay when the sources change, as a rollout adds a pod", async () => {
    const app = { pods: "web-1", container: "app", follow: true };
    const proxy = { pods: "web-1", container: "proxy", follow: true };
    const { result, rerender } = renderHook(({ s }) => useLogStream({ namespace: "shop", sources: s }), { initialProps: { s: [app, proxy] } });
    await settle();
    const [appSocket, proxySocket] = sockets;
    open(appSocket);
    open(proxySocket);
    send(appSocket!, line("web-1 started", "2026-10-05T22:00:01Z"));
    send(proxySocket!, line("proxy ready", "2026-10-05T22:00:02Z", { containerName: "proxy" }));

    // The rollout's new pod joins the app stream.
    rerender({ s: [{ ...app, pods: "web-1,web-2" }, proxy] });
    expect(result.current.logs.map((l) => l.message)).toEqual(["web-1 started", "proxy ready"]);
    await settle();
    expect(sockets).toHaveLength(3);
    expect(appSocket!.close).toHaveBeenCalled();
    expect(proxySocket!.close).not.toHaveBeenCalled();
    const joined = sockets[2]!;
    expect(params(joined).get("pod")).toBe("web-1,web-2");
    open(joined);
    // Its history has web-1's line again, shown once, and web-2's first.
    send(joined, line("web-1 started", "2026-10-05T22:00:01Z"));
    send(joined, line("web-2 started", "2026-10-05T22:00:03Z", { podName: "web-2" }));
    expect(result.current.logs.map((l) => l.message)).toEqual(["web-1 started", "proxy ready", "web-2 started"]);
    expect(result.current.statuses).toHaveLength(2);

    // The old pod goes; its lines stay.
    rerender({ s: [{ ...app, pods: "web-2" }, proxy] });
    await settle();
    expect(result.current.logs.map((l) => l.message)).toContain("web-1 started");
  });

  it("starts over when another container is picked", async () => {
    const { result, rerender } = renderHook(({ s }) => useLogStream({ namespace: "shop", sources: s }), { initialProps: { s: one } });
    await settle();
    open();
    send(sockets[0]!, line("app line", "2026-10-05T22:00:01Z"));
    rerender({ s: [{ pods: "web-1", container: "proxy", follow: true }] });
    expect(result.current.logs).toEqual([]);
  });

  it("keeps the lines of a pod whose clock runs behind another's on the same stream", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: [{ pods: "web-1,web-2", container: "app", follow: true }] }));
    await settle();
    open();
    send(sockets[0]!, line("web-1 ahead", "2026-10-05T22:00:10Z", { podName: "web-1" }));
    // web-2's clock is 5 s behind: its line is new, not a repeat.
    send(sockets[0]!, line("web-2 behind", "2026-10-05T22:00:05Z", { podName: "web-2" }));
    send(sockets[0]!, line("web-2 behind", "2026-10-05T22:00:05Z", { podName: "web-2" }));
    expect(result.current.logs.map((l) => l.message)).toEqual(["web-2 behind", "web-1 ahead"]);
  });

  it("waits twice as long after each drop, at most 30 s, and gives up after ten", async () => {
    // No jitter, so the waits are exact.
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    const waits: number[] = [];
    for (let i = 0; i < 10; i++) {
      close(1006);
      const { retryAt } = result.current.statuses[0]!;
      waits.push(Math.round((retryAt! - Date.now()) / 1000));
      await act(async () => { vi.advanceTimersByTime(40_000); });
      open();
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 30, 30, 30, 30, 30]);
    close(1006);
    expect(result.current.statuses[0]).toMatchObject({ phase: "ended", lost: true });
    vi.mocked(Math.random).mockRestore();
  });

  // The cluster's kubeconfig entry changed and KubeGlass built its clients
  // again (1012): the stream showed as a lost connection and the app
  // checked the server, for a second, though nothing was down.
  it("opens again at once, as planned, when the server closes for new clients", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    send(sockets[0]!, line("before", "2026-10-05T22:00:01Z"));
    close(1012, sockets[0], 'kubeconfig_changed: the kubeconfig entry of "colima" changed');
    expect(result.current.statuses[0]).toMatchObject({ phase: "connecting", lost: false });
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(sockets).toHaveLength(2);
    expect(params(sockets[1]!).get("sinceTime")).toBe("2026-10-05T22:00:01.000Z");
  });

  it("says the connection was lost, counts down, and reconnects on request", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    close(1006);
    expect(result.current.statuses[0]).toMatchObject({ phase: "retrying", lost: true });
    expect(result.current.statuses[0]!.retryAt).toBeGreaterThan(Date.now());
    const before = sockets.length;
    act(() => result.current.reconnect());
    expect(sockets.length).toBe(before + 1);
    expect(result.current.statuses[0]!.phase).toBe("connecting");
  });

  it("reads a stopped container once and ends", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: [{ pods: "job-1", follow: false }] }));
    await settle();
    open();
    send(sockets[0]!, line("done", "2026-10-05T22:00:00Z", { podName: "job-1" }));
    close(1001);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(sockets).toHaveLength(1);
    expect(result.current.statuses[0]).toMatchObject({ phase: "ended", lost: false, answered: true });
  });

  it("calls WebSockets unavailable when they never open, so the viewer reads over HTTP", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    close(1006);
    await act(async () => { vi.advanceTimersByTime(2_000); });
    close(1006);
    expect(result.current.statuses[0]!.phase).toBe("unavailable");
  });

  it("closes its sockets and timers on unmount", async () => {
    const { unmount } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    const ws = sockets[0]!;
    unmount();
    await act(async () => { vi.advanceTimersByTime(120_000); });
    expect(ws.close).toHaveBeenCalled();
    expect(ws.onclose).toBeNull();
    expect(sockets).toHaveLength(1);
  });
});

describe("errors the server reports", () => {
  it("keeps the error per pod and stops asking for a pod that was deleted", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: [{ pods: "web-1,web-2", container: "app", follow: true }] }));
    await settle();
    open();
    send(sockets[0]!, { type: "error", payload: { pod: "web-2", container: "app", error: 'Log stream stopped (non-retriable): failed to open log stream for pod shop/web-2: pods "web-2" not found' } });
    expect(result.current.statuses[0]!.problems).toEqual([expect.objectContaining({ pod: "web-2" })]);
    close(1001);
    await act(async () => { vi.advanceTimersByTime(2_000); });
    expect(params(sockets.at(-1)!).get("pod")).toBe("web-1");
  });

  it("keeps retrying a container that hasn't started, and clears the error once it writes", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    send(sockets[0]!, { type: "error", payload: { pod: "web-1", container: "app", error: 'container "app" in pod "web-1" is waiting to start: ContainerCreating' } });
    close(1001);
    await act(async () => { vi.advanceTimersByTime(2_000); });
    expect(params(sockets.at(-1)!).get("pod")).toBe("web-1");
    open();
    send(sockets.at(-1)!, line("started", "2026-10-05T22:00:00Z"));
    expect(result.current.statuses[0]!.problems).toEqual([]);
  });

  it("keeps the note that earlier lines were left out while new lines come", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    send(sockets[0]!, { type: "error", payload: { pod: "web-1", container: "app", code: "history_cut", error: "Earlier lines past 50 MiB left out; following new lines" } });
    send(sockets[0]!, line("new", "2026-10-05T22:00:00Z"));
    expect(result.current.statuses[0]!.problems).toEqual([expect.objectContaining({ pod: "web-1", code: "history_cut" })]);
    expect(classifyLogError("anything", "history_cut").kind).toBe("historyCut");
  });

  it("clears the note that the stream waits for the cluster once lines come again", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    send(sockets[0]!, { type: "error", payload: { pod: "web-1", container: "app", code: "cluster_unreachable", error: "Waiting for the cluster to answer before reconnecting" } });
    expect(result.current.statuses[0]!.problems).toEqual([expect.objectContaining({ pod: "web-1", code: "cluster_unreachable" })]);
    expect(classifyLogError("anything", "cluster_unreachable").kind).toBe("clusterDown");
    send(sockets[0]!, line("back", "2026-10-05T22:00:00Z"));
    expect(result.current.statuses[0]!.problems).toEqual([]);
  });

  it("clears the note that the stream waits for the cluster when the server says it answers again", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    send(sockets[0]!, { type: "error", payload: { pod: "web-1", container: "app", code: "cluster_unreachable", error: "Waiting for the cluster to answer before reconnecting" } });
    expect(result.current.statuses[0]!.problems).toHaveLength(1);
    send(sockets[0]!, { type: "error", payload: { pod: "web-1", container: "app", code: "cluster_reachable", error: "The cluster answers again" } });
    expect(result.current.statuses[0]!.problems).toEqual([]);
  });

  it("ends a stream whose only pod is gone", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    send(sockets[0]!, { type: "error", payload: { pod: "web-1", error: 'pods "web-1" not found' } });
    close(1001);
    expect(result.current.statuses[0]!.phase).toBe("ended");
  });
});

describe("the tab's cluster", () => {
  beforeEach(() => useAppStore.setState({ currentContext: "colima", contextConfirmed: true, impersonation: null }));
  afterEach(() => useAppStore.setState({ currentContext: "", contextConfirmed: false, impersonation: null }));

  it("opens with the tab's session and cluster, and again when the tab switches cluster or Act As", async () => {
    renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    expect(params(sockets[0]!).get("sid")).toBe(getSessionId());
    expect(params(sockets[0]!).get("ctx")).toBe("colima");
    act(() => { useAppStore.setState({ currentContext: "prod" }); });
    await settle();
    expect(sockets[0]!.close).toHaveBeenCalled();
    expect(params(sockets.at(-1)!).get("ctx")).toBe("prod");
    // Act As is in the URL too (wsUrl; addActAsParams is stubbed here).
    act(() => { useAppStore.getState().startImpersonating("jane", ["devs"]); });
    await settle();
    expect(sockets[1]!.close).toHaveBeenCalled();
    expect(sockets).toHaveLength(3);
  });

  it("waits for the app to move to the session's cluster when the server refuses the socket for another", async () => {
    const moved = vi.fn();
    const onMove = (e: Event) => moved((e as CustomEvent<string>).detail);
    window.addEventListener(SESSION_CONTEXT_EVENT, onMove);
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    close(4409, sockets[0], "context_mismatch: prod");
    window.removeEventListener(SESSION_CONTEXT_EVENT, onMove);
    expect(moved).toHaveBeenCalledWith("prod");
    expect(result.current.statuses[0]).toMatchObject({ phase: "connecting", lost: false });
    // No retry on the cluster the server refused; the switch opens the streams again.
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(sockets).toHaveLength(1);
  });
});

describe("frames", () => {
  it("reads a plain-text frame from an older server as a line, and ignores what isn't a line", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources: one }));
    await settle();
    open();
    act(() => { sockets[0]!.onmessage?.({ data: "plain text line" }); });
    send(sockets[0]!, { type: "ping" });
    send(sockets[0]!, { type: "log_history", payload: { entries: [{ line: "from history", timestamp: "2026-10-05T22:00:00Z" }] } });
    expect(result.current.logs.map((l) => l.message).sort()).toEqual(["from history", "plain text line"]);
  });
});

describe("classifyLogError", () => {
  it("tells the server's messages apart", () => {
    expect(classifyLogError('Log stream stopped (non-retriable): failed to open log stream for pod a/b: pods "b" not found')).toEqual({ kind: "gone", detail: 'pods "b" not found' });
    expect(classifyLogError('previous terminated container "app" in pod "b" not found').kind).toBe("noPrevious");
    expect(classifyLogError('pods "b" is forbidden: User "x" cannot get resource "pods/log"').kind).toBe("forbidden");
    expect(classifyLogError('container "app" in pod "b" is waiting to start: PodInitializing')).toMatchObject({ kind: "notStarted", reason: "PodInitializing" });
    expect(classifyLogError("container sidecar is not valid for pod b").kind).toBe("noContainer");
    expect(classifyLogError("Log stream closed: data volume limit reached (50 MiB)").kind).toBe("capped");
    expect(classifyLogError("Log stream failed after 11 reconnect attempts").kind).toBe("gaveUp");
    expect(classifyLogError("boom").kind).toBe("other");
  });
});

describe("mergeByTime", () => {
  const entry = (id: number, at: number): StreamLogEntry => ({ id, at, level: "INFO", levelKnown: false, message: String(id), isJson: false });

  it("appends newer lines and merges older ones where they belong", () => {
    const prev = [entry(1, 10), entry(2, 30)];
    expect(mergeByTime(prev, [entry(3, 40)], 10).map((e) => e.id)).toEqual([1, 2, 3]);
    expect(mergeByTime(prev, [entry(4, 20), entry(5, 5)], 10).map((e) => e.id)).toEqual([5, 1, 4, 2]);
  });

  it("keeps lines written at the same time in the order they arrived", () => {
    expect(mergeByTime([entry(1, 10)], [entry(3, 10), entry(2, 10)], 10).map((e) => e.id)).toEqual([1, 2, 3]);
  });

  it("drops the oldest beyond max", () => {
    expect(mergeByTime([entry(1, 1), entry(2, 2)], [entry(3, 3)], 2).map((e) => e.id)).toEqual([2, 3]);
  });
});

describe("withinText", () => {
  const entry = (id: number, length: number): StreamLogEntry => ({ id, at: id, level: "INFO", levelKnown: false, message: "x".repeat(length), isJson: false });

  it("keeps the newest lines whose text fits", () => {
    const lines = [entry(1, 40), entry(2, 30), entry(3, 30)];
    expect(withinText(lines, 100)).toBe(lines);
    expect(withinText(lines, 99).map((e) => e.id)).toEqual([2, 3]);
    expect(withinText(lines, 59).map((e) => e.id)).toEqual([3]);
  });
});
