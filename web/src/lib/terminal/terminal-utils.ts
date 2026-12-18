// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Terminal helpers for naming clusters. Cluster colors come from
 * lib/cluster-colors, the same as everywhere else.
 *
 * These runtime helpers are separated from type definitions in `@/types/terminal`
 * to keep the types file purely declarative.
 */

/**
 * Get a short display name for a cluster context.
 *
 * Strips common cloud-provider prefixes (AWS EKS ARN, GKE, DigitalOcean) and
 * truncates overly long names to keep the UI compact.
 *
 * @param contextName - The full Kubernetes context name.
 * @returns A human-friendly shortened name (max 20 chars).
 */
export function getClusterDisplayName(contextName: string): string {
  // Remove common prefixes/suffixes
  let name = contextName
    .replace(/^arn:aws:eks:[^:]+:\d+:cluster\//, '') // AWS EKS ARN
    .replace(/^gke_[^_]+_[^_]+_/, '') // GKE format
    .replace(/^do-[^-]+-/, '') // DigitalOcean
    .replace(/-cluster$/, '')
    .replace(/^cluster-/, '');
  // Truncate if too long
  if (name.length > 20) {
    name = `${name.substring(0, 18)  }…`;
  }
  return name || contextName;
}
