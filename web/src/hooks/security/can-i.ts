// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { apiClient, isDemoMode } from "@/lib/api";
import type { APIEnvelope, PermissionBatchResponse, PermissionCheck } from "@/types";

/** The server couldn't run a permission check: the API server failed, or the request was cut short. */
export class UncheckedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "UncheckedError";
  }
}

/**
 * Asks the server, in one batch, whether the user may do each of checks.
 * The server answers a check it couldn't run with "not allowed" and an
 * evaluationError. That is no answer, so this throws instead: the query
 * retries, and until it gets an answer the caller treats the question as
 * open rather than refused. Demo mode allows everything. cluster asks
 * another cluster than the tab's, for a dock tab or a row from it.
 */
export async function askCanI(checks: readonly PermissionCheck[], signal?: AbortSignal, cluster?: string): Promise<PermissionBatchResponse> {
  if (isDemoMode()) return { user: "demo-user", results: checks.map((c) => ({ ...c, allowed: true })) };
  const resp = await apiClient.post<APIEnvelope<PermissionBatchResponse>>("/api/v1/authz/can-i", { checks }, { signal, cluster });
  const data = resp?.data ?? { user: "", results: [] };
  const failed = data.results.find((r) => r.evaluationError);
  if (failed) throw new UncheckedError(failed.evaluationError ?? "");
  return data;
}
