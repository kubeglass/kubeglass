// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Resource kind -> color-class maps. */

/** Kind -> background dot class (for colored indicator dots). */
export const KIND_DOT_BG: Record<string, string> = {
  pod: "bg-blue-500",
  deployment: "bg-emerald-500",
  statefulset: "bg-teal-500",
  daemonset: "bg-cyan-500",
  service: "bg-violet-500",
  ingress: "bg-purple-500",
  configmap: "bg-amber-500",
  secret: "bg-red-500",
  job: "bg-orange-500",
  cronjob: "bg-yellow-500",
  namespace: "bg-gray-500",
  node: "bg-indigo-500",
  persistentvolumeclaim: "bg-pink-500",
  replicaset: "bg-sky-500",
  horizontalpodautoscaler: "bg-lime-500",
  networkpolicy: "bg-fuchsia-500",
};

