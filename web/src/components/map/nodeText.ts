// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The words the map and its list show for an object. */
import { t } from "@/i18n";
import { problemCountLabel, problemLabel, stateLabel } from "@/kinds/status";
import { hasProblem } from "@/lib/map/chains";
import { type EdgeType, type MapNode, NO_MATCHING_PODS, NO_READY_ENDPOINTS, NOT_FOUND } from "@/lib/map/types";

const SHORT_KIND: Record<string, string> = { PersistentVolumeClaim: "PVC" };

export const kindLabel = (kind: string): string => SHORT_KIND[kind] ?? kind;

/**
 * What is wrong, in a few words: "Crash-looping", "2 pods crash-looping",
 * "No ready endpoints". short leaves the count out, for labels on lines.
 */
export function reasonText(n: MapNode | undefined, short = false): string {
  const p = n?.problem;
  if (!p) return "";
  switch (p.summary.problem) {
    case NOT_FOUND: return t("map.reason.notFound");
    case NO_MATCHING_PODS: return t("map.reason.noMatchingPods");
    case NO_READY_ENDPOINTS: return t("map.reason.noReadyEndpoints");
  }
  const label = p.count > 1 && !short ? problemCountLabel(p.summary, p.count) : problemLabel(p.summary);
  return label || stateLabel(p.summary) || p.summary.problem || p.summary.state;
}

/** The second line of a healthy node: its kind and the fact that matters most. */
export function factText(n: MapNode, withKind = true): string {
  const s = n.summary;
  const parts = withKind ? [kindLabel(n.kind)] : [];
  switch (n.kind) {
    case "Deployment":
    case "StatefulSet":
    case "DaemonSet":
    case "ReplicaSet":
      if (s.ready) parts.push(s.ready);
      if (s.tone === "progress" || s.state === "ScaledDown") parts.push(stateLabel(s));
      break;
    case "Pod":
    case "Job":
      parts.push(stateLabel(s));
      break;
    case "PersistentVolumeClaim":
      if (s.state !== "Bound") parts.push(stateLabel(s));
      break;
  }
  if (n.detail && n.kind !== "Pod") parts.push(n.detail);
  return parts.filter(Boolean).join(" · ");
}

/** The node in one line, for tooltips and screen readers. */
export function describeNode(n: MapNode): string {
  const state = hasProblem(n) ? reasonText(n) : n.missing ? t("map.reason.notFound") : stateLabel(n.summary);
  return [n.name, n.kind, state, n.problem?.summary.message].filter(Boolean).join(", ");
}

/** "routes to", "selects", ...: how a parent in the list connects to a child. */
export const relationText = (type: EdgeType): string => t(`map.relation.${type}`);
