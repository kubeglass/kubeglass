// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";

import { demoPodFileContent, demoPodFiles, uploadDemoPodFile } from "../pod-files";

const pod = "notification-svc-8f7e6d5c4-kl012";
const target = (dir: string) => ({ namespace: "production", pod, container: "app", dir });
const names = (dir: string) => demoPodFiles(pod, dir).data.map((e) => e.name);

/** Runs a demo upload past its simulated transfer. */
async function upload(dir: string, file: File, overwrite = false, onProgress?: (n: number) => void) {
  const done = Promise.allSettled([uploadDemoPodFile(target(dir), file, { overwrite, onProgress })]);
  await vi.runAllTimersAsync();
  const [result] = await done;
  if (result.status === "rejected") throw result.reason;
}

describe("demo uploads", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("lists an uploaded file and shows its text", async () => {
    const progress: number[] = [];
    await upload("/tmp", new File(["a,b\n1,2\n"], "report.csv"), false, (n) => progress.push(n));
    expect(progress.at(-1)).toBe(8);
    expect(progress.length).toBeGreaterThan(2);
    const entry = demoPodFiles(pod, "/tmp").data.find((e) => e.name === "report.csv");
    expect(entry).toMatchObject({ path: "/tmp/report.csv", type: "file", size: 8 });
    expect(demoPodFileContent(pod, "/tmp/report.csv").data.content).toBe("a,b\n1,2\n");
    // Other pods don't have it.
    expect(demoPodFiles("api-gateway-1-2", "/tmp").data.map((e) => e.name)).not.toContain("report.csv");
  });

  it("answers 409 for a name that is there, unless told to overwrite", async () => {
    const err = await upload("/etc", new File(["x"], "hostname")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).errorCode).toBe("already_exists");

    await upload("/etc", new File(["new-name\n"], "hostname"), true);
    expect(names("/etc").filter((n) => n === "hostname")).toHaveLength(1);
    expect(demoPodFileContent(pod, "/etc/hostname").data.content).toBe("new-name\n");
  });

  it("refuses a directory's name and a directory that isn't there", async () => {
    await expect(upload("/", new File(["x"], "app"), true)).rejects.toMatchObject({ status: 409, errorCode: "conflict" });
    await expect(upload("/nope", new File(["x"], "a.txt"))).rejects.toMatchObject({ status: 404 });
  });

  it("keeps binary files out of the preview", async () => {
    await upload("/tmp", new File([new Uint8Array([0, 159, 146, 150])], "blob.bin"));
    expect(names("/tmp")).toContain("blob.bin");
    expect(() => demoPodFileContent(pod, "/tmp/blob.bin")).toThrow("This is a binary file. Download it instead.");
  });
});
