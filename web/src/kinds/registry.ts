// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Every kind the cluster serves: the built-in ones with their columns, plus
 * whatever discovery reports (custom resources and Kubernetes' less common
 * types), so each gets the same list and detail pages.
 */
import { Hexagon } from "lucide-react";

import type { APIGroupInfo, APIResource } from "@/types/kubernetes";

import { BUILTIN_KINDS, CATEGORIES, GROUP_CATEGORY, SKIPPED_CORE_RESOURCES, SKIPPED_GROUPS } from "./builtin";
import type { Category, KindDef, KindExtras } from "./types";

export interface KindRegistry {
  kinds: KindDef[];
  /** By id, plural, plural.group, short name or kind, case-insensitive. */
  resolve(name: string): KindDef | undefined;
  /** The kind of an object, from its apiVersion and kind. */
  forObject(apiVersion: string | undefined, kind: string): KindDef | undefined;
  /** Sidebar groups: built-in categories, then custom kinds by API group. */
  sidebar(): SidebarGroup[];
  /** False until discovery has answered; until then only built-in kinds are known. */
  discovered: boolean;
}

export interface SidebarGroup {
  category: Category;
  /** The API group, for custom kinds. */
  group?: string;
  kinds: KindDef[];
}

/** Kubernetes' own API groups: no dot, or ending in .k8s.io. */
function isKubernetesGroup(group: string): boolean {
  return group === "" || !group.includes(".") || group.endsWith(".k8s.io");
}

/**
 * A discovered kind's plural as a label, in the Kind's capitals: the
 * resource's plural from where it parts from the kind ("ClusterIssuer",
 * "clusterissuers" is "ClusterIssuers"; "Policy", "policies" is
 * "Policies"), as the built-in kinds' labels are plural ("Pods").
 */
export function pluralLabel(kind: string, plural: string): string {
  const lower = kind.toLowerCase();
  let p = 0;
  while (p < lower.length && p < plural.length && lower[p] === plural[p]) p++;
  // A plural that shares little with the kind (a short name) says nothing better than the kind.
  if (p < Math.min(3, lower.length)) return kind;
  return kind.slice(0, p) + plural.slice(p);
}

function discoveredKind(r: APIResource): KindDef {
  const kubernetes = isKubernetesGroup(r.group);
  return {
    id: kubernetes && r.group === "" ? r.name : `${r.name}.${r.group}`,
    group: r.group,
    version: r.version,
    resource: r.name,
    kind: r.kind,
    namespaced: r.namespaced,
    shortNames: r.shortNames ?? [],
    category: GROUP_CATEGORY[r.group] ?? (kubernetes ? "cluster" : "custom"),
    icon: Hexagon,
    label: () => pluralLabel(r.kind, r.name),
    features: {},
    listable: r.verbs?.includes("list") ?? true,
    creatable: r.verbs?.includes("create") ?? true,
    builtin: false,
    inSidebar: !kubernetes || r.group in GROUP_CATEGORY,
  };
}

/**
 * Builds the registry from discovery. Without discovery (still loading, or
 * not allowed) the built-in kinds are all assumed to exist.
 */
export function buildRegistry(groups: APIGroupInfo[] | undefined, extras: Record<string, KindExtras> = {}): KindRegistry {
  const served = new Map<string, APIResource>();
  for (const g of groups ?? []) {
    for (const r of g.resources ?? []) {
      if (r.name.includes("/")) continue; // subresources
      const key = `${r.group}/${r.name}`;
      // Prefer the group's preferred version when several are listed.
      if (!served.has(key) || r.version === g.preferredVersion) served.set(key, r);
    }
  }
  const discovered = served.size > 0;
  // Groups listed without their resources (they couldn't be read, or the
  // answer has only groups): an add-on's kind is there when its group is.
  const bareGroups = new Map((groups ?? []).filter((g) => !g.resources?.length).map((g) => [g.name, g]));

  const kinds: KindDef[] = [];
  const seen = new Set<string>();
  for (const k of BUILTIN_KINDS) {
    const key = `${k.group}/${k.resource}`;
    seen.add(key);
    const r = served.get(key);
    const bareGroup = k.addon ? bareGroups.get(k.group) : undefined;
    // This cluster doesn't serve it; an add-on's kind waits for discovery to say it does.
    if (!r && !bareGroup && (discovered || k.addon)) continue;
    kinds.push({ ...k, ...extras[k.id], version: r?.version ?? bareGroup?.preferredVersion ?? k.version, creatable: r?.verbs?.includes("create") ?? true });
  }
  for (const [key, r] of served) {
    if (seen.has(key) || SKIPPED_GROUPS.has(r.group) || (r.group === "" && SKIPPED_CORE_RESOURCES.has(r.name))) continue;
    const k = discoveredKind(r);
    if (k.listable) kinds.push(k);
  }

  const index = new Map<string, KindDef>();
  const add = (name: string, k: KindDef) => {
    const n = name.toLowerCase();
    if (!index.has(n)) index.set(n, k);
  };
  // Ids first so they always win, then the looser names, built-in kinds first.
  for (const k of kinds) add(k.id, k);
  for (const k of kinds) {
    add(`${k.resource}.${k.group}`, k);
    add(k.resource, k);
    add(k.kind, k);
    for (const s of k.shortNames) add(s, k);
  }
  const byGroupKind = new Map(kinds.map((k) => [`${k.group}/${k.kind}`, k]));

  return {
    kinds,
    discovered,
    resolve: (name) => index.get(name.toLowerCase()),
    forObject(apiVersion, kind) {
      const group = apiVersion?.includes("/") ? apiVersion.split("/")[0] : "";
      return byGroupKind.get(`${group}/${kind}`) ?? (apiVersion ? undefined : index.get(kind.toLowerCase()));
    },
    sidebar() {
      const out: SidebarGroup[] = [];
      for (const category of CATEGORIES) {
        const inCategory = kinds.filter((k) => k.inSidebar && k.category === category);
        if (category !== "custom") {
          if (inCategory.length) out.push({ category, kinds: inCategory });
          continue;
        }
        const byGroup = new Map<string, KindDef[]>();
        for (const k of inCategory) byGroup.set(k.group, [...(byGroup.get(k.group) ?? []), k]);
        for (const group of [...byGroup.keys()].sort()) {
          out.push({ category, group, kinds: byGroup.get(group)!.sort((a, b) => a.kind.localeCompare(b.kind)) });
        }
      }
      return out;
    },
  };
}

let current = buildRegistry(undefined);

/**
 * The registry for code outside React (link builders). useKindRegistry
 * keeps it up to date; before discovery it knows the built-in kinds.
 */
export function currentRegistry(): KindRegistry {
  return current;
}

export function setCurrentRegistry(r: KindRegistry): void {
  current = r;
}
