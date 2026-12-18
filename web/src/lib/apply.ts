// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** POST /api/v1/apply and POST /api/v1/manifests/fetch (internal/api/apply_manifest.go). */
import { apiClient, ApiError } from "@/lib/api";
import { routeTimeoutMs } from "@/lib/route-timeouts";

/** What the apply did with an object: kubectl's words, plus applied, skipped and error. */
export type ApplyAction = "created" | "configured" | "unchanged" | "applied" | "skipped" | "error";

export interface ApplyResult {
  document: number;
  item?: number;
  /** The manifest line the result is about. */
  line: number;
  apiVersion?: string;
  kind?: string;
  name?: string;
  namespace?: string;
  /** The namespace came from the dialog because the object named none. */
  namespaceDefaulted?: boolean;
  action: ApplyAction;
  message?: string;
  reason?: string;
  /** Another field manager owns fields the object sets; force takes them over. */
  conflict?: boolean;
  /** For a dry run that would change an existing object: it now, and after. */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface ApplyResponse {
  dryRun: boolean;
  results: ApplyResult[];
  failed: number;
}

export interface ApplyOptions {
  /** For objects of namespaced kinds that name no namespace. */
  namespace: string;
  dryRun?: boolean;
  force?: boolean;
}

/**
 * Applies a manifest and returns a result per object. A manifest in which
 * every object failed comes back as results too; other errors throw.
 */
export async function applyManifest(yaml: string, opts: ApplyOptions): Promise<ApplyResponse> {
  const q = new URLSearchParams();
  if (opts.dryRun) q.set("dryRun", "true");
  if (opts.force) q.set("force", "true");
  const qs = q.toString();
  try {
    // Not retried: an object with only generateName would be created twice.
    // A long manifest may take the route's whole time; the server answers
    // for every object, those it had no time for too.
    const res = await apiClient.post<{ data: ApplyResponse }>(`/api/v1/apply${qs ? `?${qs}` : ""}`, { yaml, namespace: opts.namespace }, { retries: 0, timeoutMs: routeTimeoutMs("POST /api/v1/apply") });
    return res?.data ?? { dryRun: !!opts.dryRun, results: [], failed: 0 };
  } catch (e: unknown) {
    const data = e instanceof ApiError && e.errorCode === "apply_failed" ? (e.body as { data?: ApplyResponse }).data : undefined;
    if (data) return data;
    throw e;
  }
}

/** Downloads a manifest through the server, which only fetches public HTTPS URLs. */
export async function fetchManifest(url: string): Promise<string> {
  const res = await apiClient.post<{ data: { yaml: string } }>("/api/v1/manifests/fetch", { url }, { retries: 0 });
  return res?.data.yaml ?? "";
}
