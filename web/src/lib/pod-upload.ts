// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Uploading a file into a pod's container (POST …/pods/{pod}/files/upload,
 * internal/api/pod_upload_handlers.go). The body is the file itself. It goes
 * with XMLHttpRequest rather than fetch, because only XMLHttpRequest reports
 * how much of the body has been sent.
 */
import { t } from "@/i18n";
import { apiClient, ApiError, BASE_URL, isDemoMode, P, requestHeaders } from "@/lib/api";
import { handleSignInFailure } from "@/lib/auth";

/** The largest file the server takes (internal/api: MaxUploadBytes). */
export const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;

/** Where a file goes. */
export interface UploadTarget {
  namespace: string;
  pod: string;
  container: string;
  /** The directory, absolute. */
  dir: string;
}

export interface UploadOptions {
  /** Replace a file that has the name; without it the server answers 409. */
  overwrite?: boolean;
  signal?: AbortSignal;
  /** Bytes of the file sent so far. */
  onProgress?: (loaded: number) => void;
}

/** The path the file is uploaded to; with check, the path that only checks it could be. */
export function uploadPath(target: UploadTarget, name: string, overwrite = false, check = false): string {
  const params = new URLSearchParams({ container: target.container, path: target.dir, name });
  if (overwrite) params.set("overwrite", "true");
  if (check) params.set("check", "true");
  return `/api/v1/namespaces/${P(target.namespace)}/pods/${P(target.pod)}/files/upload?${params}`;
}

/**
 * Asks whether a file named name could be uploaded into target.dir,
 * without sending it. Rejects with the ApiError the upload would get: 409
 * already_exists for a file that is there (and overwrite isn't set), 422 for
 * a container without a shell, 403 or 404 for a directory it can't write.
 */
export async function checkUpload(target: UploadTarget, name: string, options: { overwrite?: boolean; signal?: AbortSignal } = {}): Promise<void> {
  if (isDemoMode()) {
    const { checkDemoUpload } = await import("./demo-data/pod-files");
    checkDemoUpload(target, name, options.overwrite ?? false);
    return;
  }
  await apiClient.post(uploadPath(target, name, options.overwrite, true), undefined, { signal: options.signal });
}

/** The path that makes a directory, with the ones above it that are missing. */
export function mkdirPath(target: Omit<UploadTarget, "dir">, dir: string): string {
  const params = new URLSearchParams({ container: target.container, path: dir });
  return `/api/v1/namespaces/${P(target.namespace)}/pods/${P(target.pod)}/files/mkdir?${params}`;
}

/**
 * Makes dir in the container, and the directories above it that are
 * missing (mkdir -p), for a folder upload. A directory that is there is
 * no error; a file in the way is a 409.
 */
export async function makePodDirectory(target: Omit<UploadTarget, "dir">, dir: string, options: { signal?: AbortSignal } = {}): Promise<void> {
  if (isDemoMode()) {
    const { makeDemoDirectory } = await import("./demo-data/pod-files");
    makeDemoDirectory(target, dir);
    return;
  }
  await apiClient.post(mkdirPath(target, dir), undefined, { signal: options.signal });
}

function abortError(): DOMException {
  return new DOMException("The upload was canceled.", "AbortError");
}

/**
 * Uploads file into target.dir under its own name. Rejects with an ApiError
 * the server's message explains, or an AbortError when signal aborts.
 */
export async function uploadPodFile(target: UploadTarget, file: File, options: UploadOptions = {}): Promise<void> {
  const { overwrite = false, signal, onProgress } = options;
  if (signal?.aborted) throw abortError();
  if (isDemoMode()) {
    const { demoUploadPodFile } = await import("./demo-data");
    return demoUploadPodFile(target, file, { overwrite, signal, onProgress });
  }
  const path = uploadPath(target, file.name, overwrite);
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${BASE_URL}${path}`);
    // A header a cross-site form can't send (internal/middleware: CSRFProtection).
    const headers = requestHeaders(path, "POST", undefined, { "Content-Type": "application/octet-stream", "X-Requested-With": "XMLHttpRequest" });
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => onProgress?.(e.loaded);
    const onAbort = () => xhr.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => signal?.removeEventListener("abort", onAbort);
    xhr.onload = () => {
      done();
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(file.size);
        resolve();
        return;
      }
      let body: unknown = xhr.responseText;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON: keep the text */
      }
      handleSignInFailure(xhr.status, body);
      reject(new ApiError(xhr.status, xhr.statusText, body));
    };
    xhr.onerror = () => {
      done();
      reject(new TypeError(t("podFiles.upload.connectionLost")));
    };
    xhr.onabort = () => {
      done();
      reject(abortError());
    };
    xhr.send(file);
  });
}
