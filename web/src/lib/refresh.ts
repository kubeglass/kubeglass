// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import type { QueryClient } from "@tanstack/react-query";

import { forgetRefusedMetrics } from "@/hooks/observability/useMetrics";

/**
 * Pull to refresh: everything on screen is read again, pod usage too in
 * the namespaces that refused it lately.
 */
export async function refreshEverything(queryClient: QueryClient): Promise<void> {
  forgetRefusedMetrics();
  await queryClient.invalidateQueries();
}
