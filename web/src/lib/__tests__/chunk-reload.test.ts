// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";

import { RELOAD_AGAIN_AFTER_MS, reloadForMissingCode, serverAnswers } from "../chunk-reload";

/** sessionStorage as a Map. */
function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

const yes = async () => true;
const no = async () => false;

describe("reloadForMissingCode", () => {
  it("reloads once after an update took a page's code away, and leaves a second failure soon after to the page", async () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    expect(await reloadForMissingCode({ now: 1_000_000, storage, online: true, answers: yes, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    // The reloaded page fails too: no loop, the error shows.
    expect(await reloadForMissingCode({ now: 1_000_000 + 2_000, storage, online: true, answers: yes, reload })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // Much later, another update.
    expect(await reloadForMissingCode({ now: 1_000_000 + RELOAD_AGAIN_AFTER_MS + 1, storage, online: true, answers: yes, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("reloads once for two failures at the same moment, a page's script and its styles", async () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    const both = await Promise.all([1, 2].map(() => reloadForMissingCode({ now: 1_000_000, storage, online: true, answers: yes, reload })));
    expect(both).toEqual([true, false]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("doesn't reload offline, where the browser would show its offline page instead of the app", async () => {
    const reload = vi.fn();
    const answers = vi.fn(yes);
    expect(await reloadForMissingCode({ now: 1_000_000, storage: memoryStorage(), online: false, answers, reload })).toBe(false);
    expect(answers).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("doesn't reload without storage, where it couldn't tell a loop", async () => {
    const reload = vi.fn();
    const broken = { getItem: () => { throw new Error("SecurityError"); }, setItem: () => {} };
    expect(await reloadForMissingCode({ now: 1_000_000, storage: broken, online: true, answers: yes, reload })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  // While the server restarts after an update, a reload lands on the browser's "can't connect" page.
  it("doesn't reload while the KubeGlass server doesn't answer, leaving the page's Reload page", async () => {
    const reload = vi.fn();
    const storage = memoryStorage();
    expect(await reloadForMissingCode({ now: 1_000_000, storage, online: true, answers: no, reload })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    // It didn't count as the one reload.
    expect(await reloadForMissingCode({ now: 1_000_001, storage, online: true, answers: yes, reload })).toBe(true);
  });

  // backendHealthy is false when only the cluster is down, and turns false late in a restart.
  it("goes by the server's own answer, not the app's health check, which counts the cluster", async () => {
    useAppStore.setState({ backendHealthy: false });
    const reload = vi.fn();
    expect(await reloadForMissingCode({ now: 1_000_000, storage: memoryStorage(), online: true, answers: yes, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    useAppStore.setState({ backendHealthy: true });
    expect(await reloadForMissingCode({ now: 1_000_000, storage: memoryStorage(), online: true, answers: no, reload })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("serverAnswers", () => {
  afterEach(() => vi.unstubAllGlobals());

  const answer = (res: Response | Error) => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
      if (res instanceof Error) throw res;
      return res;
    });
    vi.stubGlobal("fetch", fetch);
    return fetch;
  };

  it("asks the server's /healthz past the browser's cache, with a short timeout", async () => {
    const fetch = answer(new Response("{}", { status: 200 }));
    expect(await serverAnswers()).toBe(true);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/healthz");
    expect(init).toMatchObject({ cache: "no-store" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("counts a 5xx, from a proxy that can't reach KubeGlass, as no answer", async () => {
    answer(new Response("", { status: 502 }));
    expect(await serverAnswers()).toBe(false);
  });

  it("counts a failed or timed-out request as no answer", async () => {
    answer(new TypeError("Failed to fetch"));
    expect(await serverAnswers()).toBe(false);
    answer(new DOMException("The operation timed out.", "TimeoutError"));
    expect(await serverAnswers()).toBe(false);
  });

  // The demo is static files, with no /healthz; the page reloads all the same.
  it("counts any other answer, such as the demo host's 404", async () => {
    answer(new Response("", { status: 404 }));
    expect(await serverAnswers()).toBe(true);
  });
});
