// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import type { PolicyViolation } from "@/hooks/security/usePolicyViolations";

const SEVERITY_ORDER: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

/**
 * Most urgent first, as the server sorts (policyRank in policy_handlers.go):
 * by severity, and one without by its action, a blocking one with the high
 * ones, a warning with the medium ones and the rest with the low ones.
 */
export function policyRank(v: Pick<PolicyViolation, "severity" | "action">): number {
  const rank = SEVERITY_ORDER[v.severity];
  if (rank !== undefined) return rank * 2;
  const like = v.action === "deny" ? "high" : v.action === "warn" ? "medium" : "low";
  return SEVERITY_ORDER[like]! * 2 + 1;
}
