// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a confirmation says before a change, besides the change itself:
 * the cluster it runs on when that isn't the current one (rows of a list
 * that shows several), that a cluster is production, that Argo CD or
 * Flux can put back what Git has, and Helm what the release holds. On production, a change that deletes or
 * stops something asks for a name to be typed.
 */
import { t } from "@/i18n";

import type { ClusterMarks } from "./cluster-marks";

export interface GuardMeta {
  name?: string;
  namespace?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}

/** The GitOps tool that applies an object from Git. */
export interface GitOpsOwner {
  tool: "argocd" | "flux";
  /** The Argo CD application, or the Flux Kustomization or HelmRelease. */
  name: string;
  /** Flux's object kind: Kustomization or HelmRelease. */
  kind?: string;
}

/**
 * Argo CD tracks objects by label, or by annotation as
 * "app:group/Kind:namespace/name"; Flux labels what it applies with the
 * Kustomization's or HelmRelease's name.
 */
export function gitopsOwner(meta: GuardMeta | undefined): GitOpsOwner | undefined {
  const labels = meta?.labels ?? {};
  const argo = labels["argocd.argoproj.io/instance"] ?? meta?.annotations?.["argocd.argoproj.io/tracking-id"]?.split(":")[0];
  if (argo) return { tool: "argocd", name: argo };
  const ks = labels["kustomize.toolkit.fluxcd.io/name"];
  if (ks) return { tool: "flux", kind: "Kustomization", name: ks };
  const hr = labels["helm.toolkit.fluxcd.io/name"];
  if (hr) return { tool: "flux", kind: "HelmRelease", name: hr };
  return undefined;
}

/**
 * The Helm release that installed an object, when Helm itself (not Flux)
 * manages it: Helm notes it in the meta.helm.sh annotations, older charts
 * in the app.kubernetes.io labels.
 */
export function helmOwner(meta: GuardMeta | undefined): string | undefined {
  const labels = meta?.labels ?? {};
  return meta?.annotations?.["meta.helm.sh/release-name"]
    ?? (labels["app.kubernetes.io/managed-by"] === "Helm" ? labels["app.kubernetes.io/instance"] : undefined);
}

/** What GitOps does with a change to the object, in a sentence. */
export function gitopsNote(owner: GitOpsOwner): string {
  return owner.tool === "argocd"
    ? t("changeGuard.argocd", { app: owner.name })
    : t("changeGuard.flux", { kind: owner.kind ?? "", name: owner.name });
}

export interface ChangeGuard {
  /** Objects whose desired state the change alters; Argo CD and Flux put such changes back. */
  objects?: readonly { metadata?: GuardMeta }[];
  /** It deletes, drains or stops something: on production, typeName must be typed first. */
  destructive?: boolean;
  /** What to type on production; the cluster's name when unset. */
  typeName?: string;
  /** The clusters the change runs on, when not (only) the current one: the rows' of a list that shows several. */
  clusters?: readonly string[];
}

export interface GuardNotice {
  kind: "production" | "gitops" | "cluster";
  text: string;
  /** The cluster a production notice is about, and whether its mark is a guess from its name. */
  cluster?: string;
  guessed?: boolean;
}

/** A cluster a change runs on, with how the user marked it. */
export interface GuardTarget {
  cluster: string;
  marks: ClusterMarks;
}

/**
 * The notices and the text to type for a change on these clusters, while
 * current is the one the app shows: one that runs elsewhere says where.
 */
export function guardForClusters(guard: ChangeGuard, targets: readonly GuardTarget[], current: string): { notices: GuardNotice[]; typeText?: string } {
  const notices: GuardNotice[] = [];
  const names = targets.map((x) => x.cluster).filter(Boolean);
  if (names.length > 1) notices.push({ kind: "cluster", text: t("changeGuard.clusters", { count: names.length, clusters: names.join(", ") }) });
  else if (names.length === 1 && names[0] !== current) notices.push({ kind: "cluster", text: t("changeGuard.otherCluster", { cluster: names[0], current }) });
  const production = targets.filter((x) => x.marks.production && x.cluster);
  for (const { cluster, marks } of production) {
    notices.push({ kind: "production", cluster, guessed: marks.guessed, text: marks.guessed ? t("changeGuard.productionGuess", { cluster }) : t("changeGuard.production", { cluster }) });
  }
  const objects = guard.objects ?? [];
  const owned = objects.map((o) => gitopsOwner(o.metadata)).filter((o) => o !== undefined);
  if (owned.length === 1 && objects.length === 1) notices.push({ kind: "gitops", text: gitopsNote(owned[0]!) });
  else if (owned.length > 0) notices.push({ kind: "gitops", text: t("changeGuard.gitopsMany", { count: owned.length }) });
  // Helm on its own puts back what the release holds on its next upgrade.
  const releases = objects.filter((o) => !gitopsOwner(o.metadata)).map((o) => helmOwner(o.metadata)).filter((r) => r !== undefined);
  if (releases.length === 1 && objects.length === 1) notices.push({ kind: "gitops", text: t("changeGuard.helm", { release: releases[0] }) });
  else if (releases.length > 0) notices.push({ kind: "gitops", text: t("changeGuard.helmMany", { count: releases.length }) });
  const typeText = guard.destructive && production.length > 0 ? (guard.typeName || production[0]!.cluster) : undefined;
  return { notices, typeText };
}
