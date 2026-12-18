// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";

import { downloadPath, downloadPodFile } from "../pod-download";

const target = { namespace: "shop", pod: "web-1", container: "app" };

/** A response whose body comes in chunks, and breaks off when broken is set. */
function streamed(chunks: string[], broken = false): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      if (broken) controller.error(new TypeError("network error"));
      else controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

describe("downloadPodFile", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("fetches with the tab's headers and counts what arrives", async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamed(["hello ", "world"]));
    vi.stubGlobal("fetch", fetchMock);
    const progress: number[] = [];
    const blob = await downloadPodFile(target, "/tmp/notes.txt", { onProgress: (n) => progress.push(n) });
    expect(await blob.text()).toBe("hello world");
    expect(progress.at(-1)).toBe(11);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(downloadPath(target, "/tmp/notes.txt"));
    expect((init.headers as Record<string, string>)["X-Session-ID"]).toBeTruthy();
  });

  it("asks for an archive of a directory", () => {
    expect(downloadPath(target, "/etc", true)).toBe("/api/v1/namespaces/shop/pods/web-1/files/download?path=%2Fetc&container=app&archive=true");
  });

  it("rejects with the server's error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "not_found", message: "That path does not exist in the container." }), { status: 404 })));
    const err = await downloadPodFile(target, "/tmp/gone").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).serverMessage).toBe("That path does not exist in the container.");
  });

  it("says when the download broke off", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(streamed(["part"], true)));
    await expect(downloadPodFile(target, "/tmp/big.bin")).rejects.toThrow("The download broke off before all of the file arrived.");
  });

  it("says in the UI's words when KubeGlass can't be reached", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(downloadPodFile(target, "/tmp/a.txt")).rejects.toThrow("KubeGlass couldn't be reached, so the download didn't start.");
  });

  it("passes a cancel through as it is", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("aborted", "AbortError")));
    await expect(downloadPodFile(target, "/tmp/a.txt")).rejects.toMatchObject({ name: "AbortError" });
  });
});
