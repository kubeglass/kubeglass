// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A Role's or ClusterRole's rules as kubectl describe lists them: each rule
 * broken down to one group, resource and resource name (or one non-resource
 * URL) per row, the verbs of a resource's rows put together, and the rows in
 * kubectl's order. kubectl's BreakdownRule, CompactRules and
 * SortableRuleSlice (k8s.io/kubectl/pkg/util/rbac) and CombineResourceGroup.
 */

/** A rule as the object has it; anything that isn't a list of strings counts as none. */
export interface PolicyRuleLike {
  apiGroups?: unknown;
  resources?: unknown;
  resourceNames?: unknown;
  nonResourceURLs?: unknown;
  verbs?: unknown;
}

export interface RuleRow {
  /** The resource with its group, as kubectl writes it (deployments.apps/scale); "" on a non-resource URL's row. */
  resource: string;
  /** The row's non-resource URL, or none. */
  nonResourceURLs: string[];
  /** The row's resource name, or none. */
  resourceNames: string[];
  verbs: string[];
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map((s) => (s == null ? "" : String(s))) : []);

/** kubectl's CombineResourceGroup: the group goes before a subresource. */
export function combineResourceGroup(resource: string, group: string): string {
  const slash = resource.indexOf("/");
  const name = slash < 0 ? resource : resource.slice(0, slash);
  return `${name}${group ? `.${group}` : ""}${slash < 0 ? "" : resource.slice(slash)}`;
}

interface Broken {
  group?: string;
  resource?: string;
  name?: string;
  url?: string;
  verbs: string[];
}

/** Go's %v of a []string. */
const list = (v: readonly string[]) => `[${v.join(" ")}]`;

/** What kubectl sorts the rows by: the rule's protobuf String(), verbs first. */
const sortKey = (r: Broken) =>
  `&PolicyRule{Verbs:${list(r.verbs)},APIGroups:${list(r.group === undefined ? [] : [r.group])},Resources:${list(r.resource === undefined ? [] : [r.resource])},ResourceNames:${list(r.name === undefined ? [] : [r.name])},NonResourceURLs:${list(r.url === undefined ? [] : [r.url])},}`;

export function kubectlRuleRows(rules: readonly PolicyRuleLike[]): RuleRow[] {
  const urls: Broken[] = [];
  // A resource's rows (one group, resource and name) with their verbs put together, in first-seen order.
  const simple = new Map<string, Broken>();
  for (const rule of rules) {
    const verbs = strings(rule.verbs);
    const names = strings(rule.resourceNames);
    for (const group of strings(rule.apiGroups)) {
      for (const resource of strings(rule.resources)) {
        for (const verb of verbs) {
          for (const name of names.length > 0 ? names : [undefined]) {
            const key = JSON.stringify([group, resource, name ?? null]);
            const row = simple.get(key);
            if (!row) simple.set(key, { group, resource, name, verbs: [verb] });
            else if (!row.verbs.includes(verb)) row.verbs.push(verb);
          }
        }
      }
    }
    for (const url of strings(rule.nonResourceURLs)) {
      for (const verb of verbs) urls.push({ url, verbs: [verb] });
    }
  }
  const rows = [...urls, ...simple.values()].map((r) => ({ r, key: sortKey(r) }));
  rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return rows.map(({ r }) => ({
    resource: r.resource === undefined ? "" : combineResourceGroup(r.resource, r.group ?? ""),
    nonResourceURLs: r.url === undefined ? [] : [r.url],
    resourceNames: r.name === undefined ? [] : [r.name],
    verbs: r.verbs,
  }));
}
