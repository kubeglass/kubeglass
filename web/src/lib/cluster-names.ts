// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The name a cluster is shown by: the one the user gave it in its settings,
 * else the one Headlamp gave it in the kubeconfig (headlamp_info
 * customName), else the kubeconfig context's own. The context name stays
 * what KubeGlass and kubectl use; it is shown next to a name of the user's.
 */
import type { ClusterMark } from "@/stores/appStore";

export interface ClusterName {
  /** What to show. */
  name: string;
  /** The kubeconfig context. */
  context: string;
  /** The name isn't the context's. */
  renamed: boolean;
}

export function clusterName(context: string, mark?: Pick<ClusterMark, "displayName">, kubeconfigName?: string): ClusterName {
  const name = mark?.displayName?.trim() || kubeconfigName?.trim() || context;
  return { name, context, renamed: name !== context };
}

/**
 * A cloud context name's cluster part, for where a name has little room
 * (the top bar's pill), as Lens and Headlamp list them: "prod-payments" for
 * the EKS ARN arn:aws:eks:us-east-1:123456789012:cluster/prod-payments that
 * `aws eks update-kubeconfig` writes, "web-cluster" for gcloud's
 * gke_my-project_us-central1-a_web-cluster. Other names, and a cloud name
 * whose cluster part another of `others` has too (one name in two
 * regions), stay as they are.
 */
export function shortClusterName(name: string, others: readonly string[] = []): string {
  const short = cloudClusterPart(name);
  if (!short || others.some((o) => o !== name && cloudClusterPart(o) === short)) return name;
  return short;
}

function cloudClusterPart(name: string): string | undefined {
  return /^arn:aws[\w-]*:eks:[^:]*:[^:]*:cluster\/(.+)$/.exec(name)?.[1] ?? /^gke_[^_]+_[^_]+_(.+)$/.exec(name)?.[1];
}
