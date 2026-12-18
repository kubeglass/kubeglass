// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Why Kubernetes refused a request in its own words (ApiError.detail, such
 * as "cannot unmarshal string into Go struct field DeploymentSpec.spec.
 * replicas of type int32"), when it says more than message, the words
 * already shown. Anything else has none.
 */
export function errorReason(error: unknown, message = ""): string | undefined {
  const detail = (error as { detail?: unknown } | null)?.detail;
  if (typeof detail !== "string" || !detail.trim()) return undefined;
  const reason = detail.trim();
  // A message such as "Kyverno refused this change: …" often ends with it.
  const at = reason.lastIndexOf(": ");
  const tail = at < 0 ? reason : reason.slice(at + 2);
  if (message.includes(reason) || (tail.length >= 12 && message.includes(tail))) return undefined;
  return reason;
}
