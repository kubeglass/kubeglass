// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * ResourceQuotas and LimitRanges as people read them: a quota's resources
 * grouped into compute, storage and object counts with their values in
 * cores and bytes, which requests and limits it makes every pod set (and
 * whether a LimitRange fills them in), and a LimitRange's rules as one
 * table per type.
 */
import { formatAmount } from "@/lib/quantity";

export type QuotaGroup = "compute" | "storage" | "objects";

const COMPUTE = /^(?:requests\.|limits\.)?(?:cpu|memory|ephemeral-storage|hugepages-.+)$/;

/** Which part of the quota a resource name belongs to. */
export function quotaGroup(resource: string): QuotaGroup {
  if (resource === "requests.storage" || resource === "persistentvolumeclaims" || resource.includes(".storageclass.storage.k8s.io/")) return "storage";
  if (COMPUTE.test(resource) || /^(?:requests|limits)\.[^/]+\/[^/]+$/.test(resource)) return "compute";
  return "objects";
}

export type Unit = "cores" | "bytes" | "count";

/** How a resource's amounts read: CPU in cores, memory and storage in bytes, the rest as counts. */
export function quotaUnit(resource: string): Unit {
  const base = resource.replace(/^(?:requests|limits)\./, "").replace(/^.*\.storageclass\.storage\.k8s\.io\//, "");
  if (base === "cpu") return "cores";
  if (base === "memory" || base === "storage" || base === "ephemeral-storage" || base.startsWith("hugepages-") || base === "requests.storage") return "bytes";
  return "count";
}

/** An amount in its unit: "1.3" or "300m" cores, "1.6Gi", or the quantity as written. */
export function formatQuotaAmount(resource: string, q: string): string {
  return formatAmount(quotaUnit(resource), q);
}

/** What a quota's scopes limit it to. */
export function quotaScopes(obj: { spec?: { scopes?: string[]; scopeSelector?: { matchExpressions?: { scopeName?: string; operator?: string; values?: string[] }[] } } }) {
  const scopes = (obj.spec?.scopes ?? []).map((name) => ({ name, operator: undefined as string | undefined, values: [] as string[] }));
  for (const e of obj.spec?.scopeSelector?.matchExpressions ?? []) {
    if (e.scopeName) scopes.push({ name: e.scopeName, operator: e.operator, values: e.values ?? [] });
  }
  return scopes;
}

export interface LimitItem {
  type?: string;
  default?: Record<string, string>;
  defaultRequest?: Record<string, string>;
  max?: Record<string, string>;
  min?: Record<string, string>;
  maxLimitRequestRatio?: Record<string, string>;
}

export interface LimitRangeLike {
  metadata?: { name?: string; namespace?: string };
  spec?: { limits?: LimitItem[] };
}

export const LIMIT_FIELDS = ["min", "max", "defaultRequest", "default", "maxLimitRequestRatio"] as const;
export type LimitField = (typeof LIMIT_FIELDS)[number];

/** One row of a LimitRange table: a resource and its values per field. */
export interface LimitRow { resource: string; values: Partial<Record<LimitField, string>> }

/** A LimitRange's rules, one table per type (Container, Pod, PersistentVolumeClaim), in that order. */
export function limitTables(lr: LimitRangeLike): { type: string; rows: LimitRow[] }[] {
  const byType = new Map<string, Map<string, LimitRow>>();
  for (const item of lr.spec?.limits ?? []) {
    const type = item.type ?? "Container";
    const rows = byType.get(type) ?? new Map<string, LimitRow>();
    byType.set(type, rows);
    for (const field of LIMIT_FIELDS) {
      for (const [resource, v] of Object.entries(item[field] ?? {})) {
        const row = rows.get(resource) ?? { resource, values: {} };
        row.values[field] = v;
        rows.set(resource, row);
      }
    }
  }
  const order = (type: string) => { const i = ["Container", "Pod", "PersistentVolumeClaim"].indexOf(type); return i < 0 ? 3 : i; };
  return [...byType.entries()]
    .sort(([a], [b]) => order(a) - order(b) || a.localeCompare(b))
    .map(([type, rows]) => ({ type, rows: [...rows.values()].sort((a, b) => a.resource.localeCompare(b.resource)) }));
}

/**
 * The requests and limits a quota makes every new pod set: with a quota on
 * requests.cpu, a pod whose containers don't request CPU is rejected,
 * unless a LimitRange gives containers a default. `covered` names the
 * LimitRange that does.
 */
export function requiredByQuota(hard: Record<string, string>, limitRanges: readonly LimitRangeLike[]): { field: string; coveredBy?: string }[] {
  const out: { field: string; coveredBy?: string }[] = [];
  for (const resource of ["cpu", "memory"]) {
    const fields = [
      ...(`requests.${resource}` in hard || resource in hard ? [`requests.${resource}`] : []),
      ...(`limits.${resource}` in hard ? [`limits.${resource}`] : []),
    ];
    for (const field of fields) {
      const isLimit = field.startsWith("limits.");
      const by = limitRanges.find((lr) => (lr.spec?.limits ?? []).some((i) => (i.type ?? "Container") === "Container"
        // A default limit is also the default request when no default request is set.
        && (i.default?.[resource] !== undefined || (!isLimit && i.defaultRequest?.[resource] !== undefined))));
      out.push({ field, coveredBy: by?.metadata?.name });
    }
  }
  return out;
}
