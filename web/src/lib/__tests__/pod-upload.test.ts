// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";

import { checkUpload, makePodDirectory, uploadPath, uploadPodFile } from "../pod-upload";

/** An XMLHttpRequest that answers when the test says. */
class FakeXHR {
  static last: FakeXHR | undefined;
  method = "";
  url = "";
  headers: Record<string, string> = {};
  body: unknown;
  status = 0;
  statusText = "";
  responseText = "";
  upload: { onprogress: ((e: { loaded: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: unknown) {
    this.body = body;
    FakeXHR.last = this;
  }
  abort() {
    this.onabort?.();
  }
  respond(status: number, body: unknown, statusText = "") {
    this.status = status;
    this.statusText = statusText;
    this.responseText = typeof body === "string" ? body : JSON.stringify(body);
    this.onload?.();
  }
}

const target = { namespace: "shop", pod: "web-1", container: "app", dir: "/tmp" };
const file = () => new File(["hello world"], "notes.txt", { type: "text/plain" });

/** The request uploadPodFile made, once it has made it. */
async function sent(): Promise<FakeXHR> {
  await vi.waitFor(() => expect(FakeXHR.last).toBeDefined());
  return FakeXHR.last!;
}

describe("uploadPodFile", () => {
  beforeEach(() => {
    FakeXHR.last = undefined;
    vi.stubGlobal("XMLHttpRequest", FakeXHR);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("sends the file as the body, with the headers changes need, and reports progress", async () => {
    const progress: number[] = [];
    const done = uploadPodFile(target, file(), { onProgress: (n) => progress.push(n) });
    const xhr = await sent();
    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe("/api/v1/namespaces/shop/pods/web-1/files/upload?container=app&path=%2Ftmp&name=notes.txt");
    expect(xhr.body).toBeInstanceOf(File);
    expect(xhr.headers["X-Requested-With"]).toBe("XMLHttpRequest");
    expect(xhr.headers["Content-Type"]).toBe("application/octet-stream");
    expect(xhr.headers["X-Session-ID"]).toBeTruthy();
    xhr.upload.onprogress?.({ loaded: 4 });
    xhr.respond(201, { data: { path: "/tmp/notes.txt", size: 11 } });
    await expect(done).resolves.toBeUndefined();
    expect(progress).toEqual([4, 11]);
  });

  it("asks to overwrite only when told to", () => {
    expect(uploadPath(target, "a b.txt")).not.toContain("overwrite");
    expect(uploadPath(target, "a b.txt", true)).toContain("name=a+b.txt&overwrite=true");
  });

  it("rejects with the server's answer", async () => {
    const done = uploadPodFile(target, file());
    (await sent()).respond(409, { error: "already_exists", message: "notes.txt already exists in /tmp." }, "Conflict");
    const err = await done.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).errorCode).toBe("already_exists");
    expect((err as ApiError).serverMessage).toBe("notes.txt already exists in /tmp.");
  });

  it("stops when canceled", async () => {
    const controller = new AbortController();
    const done = uploadPodFile(target, file(), { signal: controller.signal });
    await sent();
    controller.abort();
    await expect(done).rejects.toMatchObject({ name: "AbortError" });
  });

  it("says when the connection broke off", async () => {
    const done = uploadPodFile(target, file());
    (await sent()).onerror?.();
    await expect(done).rejects.toThrow("The connection to KubeGlass broke off before the upload finished.");
  });
});

describe("checkUpload", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks the server with no file, and rejects with its refusal", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    await checkUpload(target, "notes.txt");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/namespaces/shop/pods/web-1/files/upload?container=app&path=%2Ftmp&name=notes.txt&check=true");
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "already_exists", message: "notes.txt already exists in /tmp." }), { status: 409 }));
    await expect(checkUpload(target, "notes.txt")).rejects.toMatchObject({ status: 409, errorCode: "already_exists" });
  });
});

describe("makePodDirectory", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks the server to make the folder and the ones above it", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ data: { path: "/tmp/site/css" } }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    await makePodDirectory(target, "/tmp/site/css");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/namespaces/shop/pods/web-1/files/mkdir?container=app&path=%2Ftmp%2Fsite%2Fcss");
    expect(init.method).toBe("POST");
  });
});
