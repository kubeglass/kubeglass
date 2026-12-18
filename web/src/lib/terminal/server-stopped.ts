// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Whether the KubeGlass server stopped, for a shell whose socket it closed
 * with 1001 (going away): it does so when it shuts down (Ctrl-C at its
 * terminal, a restart), and a shell can end that way too.
 */
import { apiClient } from "@/lib/api";

/** How long /healthz may take before KubeGlass counts as stopped. */
const STOP_CHECK_MS = 3_000;

/** Whether KubeGlass doesn't answer /healthz, which it always answers while it runs. */
export async function kubeGlassStopped(): Promise<boolean> {
  try {
    await apiClient.get("/healthz", { retries: 0, signal: AbortSignal.timeout(STOP_CHECK_MS) });
    return false;
  } catch {
    return true;
  }
}
