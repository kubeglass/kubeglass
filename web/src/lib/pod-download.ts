// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Downloading a file or a directory (as a tar archive) from a pod's
 * container (GET …/pods/{pod}/files/download). It goes with fetch and the
 * headers every request of the tab carries, so it runs as the tab's
 * session and cluster and as the Act As identity, which a plain link
 * can't send; the browser saves the file once all of it has arrived.
 */
import { t } from "@/i18n";
import { ApiError, BASE_URL, isDemoMode, P, requestHeaders } from "@/lib/api";
import { handleSignInFailure } from "@/lib/auth";

export interface DownloadTarget {
  namespace: string;
  pod: string;
  container: string;
}

export interface DownloadOptions {
  /** A directory, sent as a tar archive. */
  archive?: boolean;
  signal?: AbortSignal;
  /** Bytes received so far. */
  onProgress?: (loaded: number) => void;
}

export function downloadPath(target: DownloadTarget, path: string, archive = false): string {
  const params = new URLSearchParams({ path, container: target.container });
  if (archive) params.set("archive", "true");
  return `/api/v1/namespaces/${P(target.namespace)}/pods/${P(target.pod)}/files/download?${params}`;
}

/**
 * The file at path, whole. Rejects with the server's ApiError (no such
 * file, no permission, no shell), an AbortError when signal aborts, or an
 * Error when KubeGlass couldn't be reached or the download broke off
 * before its end.
 */
export async function downloadPodFile(target: DownloadTarget, path: string, options: DownloadOptions = {}): Promise<Blob> {
  const { archive = false, signal, onProgress } = options;
  if (isDemoMode()) {
    const { demoPodFileBytes } = await import("./demo-data/pod-files");
    const blob = demoPodFileBytes(target.pod, path);
    onProgress?.(blob.size);
    return blob;
  }
  const apiPath = downloadPath(target, path, archive);
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${apiPath}`, { headers: requestHeaders(apiPath, "GET"), signal });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    // The browser's own words ("Failed to fetch") are in its language, not the UI's.
    throw new Error(t("podFiles.downloads.connectionLost"), { cause: e });
  }
  if (!res.ok) {
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* not JSON: keep the text */
    }
    handleSignInFailure(res.status, body);
    throw new ApiError(res.status, res.statusText, body);
  }
  try {
    if (!res.body || typeof TransformStream === "undefined") return await res.blob();
    // Counted on the way through; the browser keeps the bytes, not this code.
    let loaded = 0;
    const counted = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        loaded += chunk.byteLength;
        onProgress?.(loaded);
        controller.enqueue(chunk);
      },
    }));
    return await new Response(counted).blob();
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    // The server breaks the response off when the file couldn't be read to its end.
    throw new Error(t("podFiles.downloads.brokeOff"), { cause: e });
  }
}

/** Saves blob as a file named name, as a link with download would. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // After the browser has taken it.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
