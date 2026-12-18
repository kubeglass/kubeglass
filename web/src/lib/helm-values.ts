// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Helm values: reading a values file, the overrides an install sends (what
 * differs from the chart's defaults), and what changed between two sets.
 */
import { dump, load, YAMLException } from "js-yaml";

import { t } from "@/i18n";

export type Values = Record<string, unknown>;

export const isValuesMap = (v: unknown): v is Values => v !== null && typeof v === "object" && !Array.isArray(v);

/** A values file read: the values, or why it can't be read and where. */
export type ParsedValues = { values: Values; error?: undefined; line?: undefined; column?: undefined } | { values?: undefined; error: string; line?: number; column?: number };

/** Reads a values file. Empty text, or only comments, is no values. */
export function parseValues(text: string): ParsedValues {
  // js-yaml refuses a document with nothing in it.
  const empty = text.split("\n").every((l) => {
    const s = l.trim();
    return !s || s.startsWith("#") || s === "---";
  });
  if (empty) return { values: {} };
  let v: unknown;
  try {
    v = load(text);
  } catch (e: unknown) {
    if (e instanceof YAMLException) return { error: e.reason || e.message, line: e.mark ? e.mark.line + 1 : undefined, column: e.mark ? e.mark.column + 1 : undefined };
    return { error: t("yamlEditor.yamlParseError") };
  }
  if (v === null || v === undefined) return { values: {} };
  if (!isValuesMap(v)) return { error: t("helmValues.notAMap"), line: 1, column: 1 };
  return { values: v };
}

/** Values as YAML, "" for none. */
export function valuesYaml(v: Values | undefined | null): string {
  return v && Object.keys(v).length > 0 ? dump(v, { lineWidth: -1, noRefs: true }) : "";
}

/** Deep equality of JSON-like values. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  }
  if (isValuesMap(a) && isValuesMap(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && sameValue(a[k], b[k]));
  }
  return false;
}

/**
 * What an install sends as the release's values: the values written that
 * differ from the chart's defaults, so helm get values shows only those
 * and an upgrade to a newer chart picks up its new defaults. As with
 * helm install -f, a key left out keeps its default; null removes one.
 */
export function valuesOverrides(defaults: Values, edited: Values): Values {
  const out: Values = {};
  for (const [k, v] of Object.entries(edited)) {
    const d = defaults[k];
    if (isValuesMap(v) && isValuesMap(d)) {
      const sub = valuesOverrides(d, v);
      if (Object.keys(sub).length > 0) out[k] = sub;
    } else if (!(k in defaults) || !sameValue(v, d)) {
      out[k] = v;
    }
  }
  return out;
}

/** Values as Helm merges user-supplied ones onto a chart's defaults: maps merge, null removes a key. */
export function mergeValues(base: Values, over: Values): Values {
  const out: Values = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = base[k];
    if (v === null) delete out[k];
    else out[k] = isValuesMap(v) && isValuesMap(b) ? mergeValues(b, v) : v;
  }
  return out;
}

/** A value that differs between two sets, by its path ("ui.message"). */
export interface ValueChange {
  path: string;
  kind: "added" | "removed" | "changed";
  before?: unknown;
  after?: unknown;
}

const plainKey = /^[A-Za-z_][\w-]*$/;

function joinPath(prefix: string, key: string): string {
  if (plainKey.test(key)) return prefix ? `${prefix}.${key}` : key;
  return `${prefix}[${JSON.stringify(key)}]`;
}

/** The values that differ between before and after; lists compare whole. */
export function valueChanges(before: Values, after: Values, prefix = ""): ValueChange[] {
  const out: ValueChange[] = [];
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  for (const k of keys) {
    const path = joinPath(prefix, k);
    const b = before[k];
    const a = after[k];
    if (!(k in after)) out.push({ path, kind: "removed", before: b });
    else if (!(k in before)) out.push({ path, kind: "added", after: a });
    else if (isValuesMap(b) && isValuesMap(a)) out.push(...valueChanges(b, a, path));
    else if (!sameValue(a, b)) out.push({ path, kind: "changed", before: b, after: a });
  }
  return out;
}

/** A value on one line, for a list of changes. */
export function formatValue(v: unknown, max = 120): string {
  const s = v === undefined ? "" : (JSON.stringify(v) ?? "");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
