// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "@/lib/api";

import { fetchWholeLog, SERVER_LOG_BYTES } from "../wholeLog";

afterEach(() => vi.restoreAllMocks());

const query = (path: string) => new URL(path, "http://x").searchParams;

describe("fetchWholeLog", () => {
  it("reads each container's whole log and puts the lines in time order, tagged, with the API server's times", async () => {
    const getText = vi.spyOn(apiClient, "getText").mockImplementation(async (path) => (path.includes("/web-1/")
      ? "2026-10-05T22:00:00Z INFO one\n2026-10-05T22:00:02.5Z INFO three\n"
      : "2026-10-05T22:00:01.25Z \x1b[31mINFO two\x1b[0m\n"));
    const whole = await fetchWholeLog({
      namespace: "shop", previous: true, cluster: "prod",
      targets: [{ pod: "web-1", container: "app" }, { pod: "web-2", container: "app" }],
      tag: (pod) => pod,
    });
    expect(getText).toHaveBeenCalledWith("/api/v1/namespaces/shop/pods/web-1/log?container=app&timestamps=true&tailLines=0&previous=true", expect.objectContaining({ cluster: "prod" }));
    expect(whole.text).toBe([
      "2026-10-05T22:00:00Z [web-1] INFO one",
      "2026-10-05T22:00:01.25Z [web-2] INFO two",
      "2026-10-05T22:00:02.5Z [web-1] INFO three",
    ].join("\n"));
    expect(whole).toMatchObject({ capped: [], left: 0 });
  });

  // A time range's download held every line of the log, or none of the range on a busy pod.
  it("reads a time range's lines when one is picked", async () => {
    const getText = vi.spyOn(apiClient, "getText").mockResolvedValue("2026-10-05T22:00:00Z INFO recent\n");
    await fetchWholeLog({ namespace: "shop", previous: false, targets: [{ pod: "web-1", container: "app" }], sinceSeconds: 900 });
    const q = query(getText.mock.calls[0]![0]);
    expect([q.get("sinceSeconds"), q.get("tailLines")]).toEqual(["900", "0"]);
  });

  // Over 10 MB the server sent the oldest 10 MB, and none of the lines the viewer showed.
  it("takes the newest lines of a log longer than the server sends, and names it", async () => {
    const line = `2026-10-05T22:00:00Z ${"x".repeat(1000)}\n`;
    const full = line.repeat(Math.ceil(SERVER_LOG_BYTES / line.length));
    const getText = vi.spyOn(apiClient, "getText").mockImplementation(async (path) => (!path.includes("/big/") ? "2026-10-05T22:00:00Z small\n"
      : query(path).get("tailLines") === "0" ? full : "2026-10-05T23:59:59Z the newest\n"));
    const whole = await fetchWholeLog({ namespace: "shop", previous: false, targets: [{ pod: "big", container: "app" }, { pod: "small", container: "app" }] });
    const asked = getText.mock.calls.map(([path]) => query(path).get("tailLines"));
    // The first read counts the lines 10 MB holds; the second asks for as many of the newest as fit.
    expect(asked[0]).toBe("0");
    expect(Number(asked[1])).toBeGreaterThan(9000);
    expect(Number(asked[1])).toBeLessThan(full.split("\n").length - 1);
    expect(whole.capped).toEqual([{ pod: "big", container: "app" }]);
    expect(whole.text).toContain("the newest");
  });

  // Short startup lines, then long JSON lines: 0.9 of the oldest 10 MB's line count was over 10 MB of the newest,
  // which the server cut, so the file lacked the newest lines and said it had them.
  it("asks for fewer lines again while the newest are still more than the server sends", async () => {
    const short = `2026-10-05T22:00:00Z ${"s".repeat(78)}\n`;
    const long = `2026-10-05T23:00:00Z ${"{\"json\":1}".repeat(398)}\n`;
    const last = "2026-10-05T23:59:59Z the newest\n";
    const shorts = 110_000;
    const longs = 3_000;
    const getText = vi.spyOn(apiClient, "getText").mockImplementation(async (path) => {
      const tail = Number(query(path).get("tailLines"));
      const nLong = tail === 0 ? longs : Math.min(tail, longs);
      const nShort = tail === 0 ? shorts : Math.max(0, Math.min(tail - longs, shorts));
      // As the server does: the first 10 MiB of what the API server sends.
      return (short.repeat(nShort) + long.repeat(nLong - 1) + last).slice(0, SERVER_LOG_BYTES);
    });
    const whole = await fetchWholeLog({ namespace: "shop", previous: false, targets: [{ pod: "big", container: "app" }] });
    expect(whole.capped).toEqual([{ pod: "big", container: "app" }]);
    // Not toContain: a failure would print 10 MB.
    expect(whole.text.endsWith("the newest")).toBe(true);
    expect(new Blob([whole.text]).size).toBeLessThan(SERVER_LOG_BYTES);
    expect(getText.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it("leaves out the containers past maxText", async () => {
    vi.spyOn(apiClient, "getText").mockResolvedValue(`2026-10-05T22:00:00Z ${"x".repeat(100)}\n`);
    const whole = await fetchWholeLog({
      namespace: "shop", previous: false,
      targets: [{ pod: "a", container: "app" }, { pod: "b", container: "app" }, { pod: "c", container: "app" }],
      maxText: 50,
    });
    expect(whole.left).toBe(2);
  });
});
