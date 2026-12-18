// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The fields that differ between two pod templates, named as the change
 * record names them (internal/changes.Diff): list items by their name,
 * spec.template.spec.containers[app].image, so lib/change-text says them in
 * words ("Image of app").
 */
import type { FieldChange } from "@/hooks/observability/useChanges";

/** A long value (an embedded config file) is cut here. */
const MAX_VALUE = 300;

/** The ReplicaSet controller's label, different in every revision. */
const TEMPLATE_HASH = "pod-template-hash";

function join(prefix: string, key: string): string {
  if (!prefix) return key;
  if (prefix.startsWith("metadata.") || /[./]/.test(key)) return `${prefix}[${key}]`;
  return `${prefix}.${key}`;
}

/**
 * Nested maps and lists as path → value, as internal/changes flattens them.
 * A list item named in its path leaves its name field out: it says only
 * what the path does, and an added env var read as two changes. An item
 * that has only a name (an image pull secret) gets the name as its value.
 */
export function flatten(prefix: string, v: unknown, out: Map<string, string> = new Map(), named = false): Map<string, string> {
  if (Array.isArray(v)) {
    if (v.length === 0) out.set(prefix, "[]");
    v.forEach((item, i) => {
      const name = item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string" ? (item as { name: string }).name : "";
      flatten(`${prefix}[${name || i}]`, item, out, !!name);
    });
  } else if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>).filter(([k]) => !(named && k === "name"));
    if (named && entries.length === 0) out.set(prefix, (v as { name: string }).name);
    else if (entries.length === 0) out.set(prefix, "{}");
    for (const [k, child] of entries) flatten(join(prefix, k), child, out);
  } else if (typeof v === "string") {
    out.set(prefix, v);
  } else {
    out.set(prefix, v === undefined || v === null ? "null" : JSON.stringify(v));
  }
  return out;
}

const clip = (s: string | undefined) => (s && s.length > MAX_VALUE ? `${s.slice(0, MAX_VALUE)}…` : s);

interface TemplateLike {
  metadata?: { labels?: Record<string, string>; annotations?: Record<string, string>; [k: string]: unknown };
  spec?: unknown;
}

/** The template without what changes with every revision anyway. */
function comparable(template: TemplateLike | undefined): TemplateLike {
  const labels = { ...template?.metadata?.labels };
  delete labels[TEMPLATE_HASH];
  // creationTimestamp: null in every template.
  const { creationTimestamp: _created, ...metadata } = template?.metadata ?? {};
  return { metadata: { ...metadata, labels }, spec: template?.spec };
}

/** What changes going from the `from` pod template to `to`, sorted by path. */
export function templateChanges(from: TemplateLike | undefined, to: TemplateLike | undefined): FieldChange[] {
  const before = flatten("spec.template", comparable(from));
  const after = flatten("spec.template", comparable(to));
  const paths = [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p)).sort();
  // An empty map or list on one side and fields under it on the other is one change, not two.
  return paths
    .filter((p) => !standIn(p, before, after) && !standIn(p, after, before))
    .map((p) => ({ path: p, old: clip(before.get(p)), new: clip(after.get(p)) }));
}

/**
 * Whether p stands, on one side only, for fields under it on the other: an
 * empty map or list, or a list item that had only its name
 * (internal/changes.standIn).
 */
function standIn(p: string, one: Map<string, string>, other: Map<string, string>): boolean {
  const v = one.get(p);
  if (v === undefined || (v !== "{}" && v !== "[]" && !p.endsWith("]")) || other.has(p)) return false;
  for (const q of other.keys()) if (q.startsWith(`${p}.`) || q.startsWith(`${p}[`)) return true;
  return false;
}
