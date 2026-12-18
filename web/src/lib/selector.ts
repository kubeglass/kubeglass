// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Matching labels against a Kubernetes label selector, as the API server does. */

export interface LabelSelector {
  matchLabels?: Record<string, string>;
  matchExpressions?: Array<{ key: string; operator: string; values?: string[] }>;
}

/**
 * Whether labels satisfy selector. A selector with no terms matches
 * nothing here: a Service or workload without one selects no pods.
 */
export function selectorMatches(selector: LabelSelector | Record<string, string> | undefined, labels: Record<string, string> | undefined): boolean {
  if (!selector) return false;
  // A Service's selector is a plain label map.
  const sel: LabelSelector = "matchLabels" in selector || "matchExpressions" in selector
    ? selector
    : { matchLabels: selector as Record<string, string> };
  const terms = Object.keys(sel.matchLabels ?? {}).length + (sel.matchExpressions?.length ?? 0);
  if (terms === 0) return false;
  const l = labels ?? {};
  for (const [k, v] of Object.entries(sel.matchLabels ?? {})) {
    if (l[k] !== v) return false;
  }
  for (const e of sel.matchExpressions ?? []) {
    const has = e.key in l;
    const values = e.values ?? [];
    switch (e.operator) {
      case "In": if (!has || !values.includes(l[e.key]!)) return false; break;
      case "NotIn": if (has && values.includes(l[e.key]!)) return false; break;
      case "Exists": if (!has) return false; break;
      case "DoesNotExist": if (has) return false; break;
      default: return false;
    }
  }
  return true;
}

/**
 * The selector in the API's labelSelector syntax ("app=web,tier in (a,b)"),
 * or undefined when it selects nothing.
 */
export function selectorString(selector: LabelSelector | undefined): string | undefined {
  const parts = Object.entries(selector?.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`);
  for (const e of selector?.matchExpressions ?? []) {
    const values = (e.values ?? []).join(",");
    switch (e.operator) {
      case "In": parts.push(`${e.key} in (${values})`); break;
      case "NotIn": parts.push(`${e.key} notin (${values})`); break;
      case "Exists": parts.push(e.key); break;
      case "DoesNotExist": parts.push(`!${e.key}`); break;
      default: return undefined;
    }
  }
  return parts.length ? parts.join(",") : undefined;
}

/** One requirement of a selector in kubectl's syntax (-l). */
export interface SelectorRequirement {
  key: string;
  op: "exists" | "absent" | "=" | "!=" | "in" | "notin" | ">" | "<";
  values: string[];
}

// A label key: an optional DNS subdomain prefix and a name of up to 63 characters.
const NAME = "[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?";
const PREFIX = "[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*";
const KEY = `((?:${PREFIX}/)?${NAME})`;
const VALUE = `(${NAME})?`;

const EXISTS = new RegExp(`^(!?)\\s*${KEY}$`);
const EQUALS = new RegExp(`^${KEY}\\s*(==|=|!=)\\s*${VALUE}$`);
const SET = new RegExp(`^${KEY}\\s+(in|notin)\\s*\\(([^()]*)\\)$`);
const COMPARE = new RegExp(`^${KEY}\\s*([<>])\\s*(\\d+)$`);
const VALUE_ONLY = new RegExp(`^${VALUE}$`);

/** The requirements of a selector: split on commas outside parentheses. */
function splitRequirements(selector: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) {
      out.push(selector.slice(start, i));
      start = i + 1;
    }
  }
  out.push(selector.slice(start));
  return out.map((r) => r.trim());
}

function requirement(text: string): SelectorRequirement | undefined {
  let m = EXISTS.exec(text);
  if (m) return { key: m[2]!, op: m[1] ? "absent" : "exists", values: [] };
  m = EQUALS.exec(text);
  if (m) return { key: m[1]!, op: m[2] === "!=" ? "!=" : "=", values: [m[3] ?? ""] };
  m = COMPARE.exec(text);
  if (m) return { key: m[1]!, op: m[2] as ">" | "<", values: [m[3]!] };
  m = SET.exec(text);
  if (m) {
    const values = m[3]!.split(",").map((v) => v.trim());
    if (values.some((v) => v === "" || !VALUE_ONLY.test(v))) return undefined;
    return { key: m[1]!, op: m[2] as "in" | "notin", values };
  }
  return undefined;
}

/**
 * Reads a label selector in kubectl's syntax (app=web,tier!=db,
 * env in (a,b),!canary), as the API server would: the requirements and the
 * selector written out plainly, or the first requirement that isn't valid.
 */
export function parseSelectorString(selector: string): { selector: string; requirements: SelectorRequirement[] } | { error: string } {
  const requirements: SelectorRequirement[] = [];
  for (const text of splitRequirements(selector)) {
    const r = requirement(text);
    if (!r) return { error: text || selector };
    requirements.push(r);
  }
  const written = requirements.map((r) => {
    switch (r.op) {
      case "exists": return r.key;
      case "absent": return `!${r.key}`;
      case "in": case "notin": return `${r.key} ${r.op} (${r.values.join(",")})`;
      default: return `${r.key}${r.op}${r.values[0]}`;
    }
  });
  return { selector: written.join(","), requirements };
}

/** Whether labels satisfy every requirement, as the API server decides. */
export function requirementsMatch(requirements: readonly SelectorRequirement[], labels: Record<string, string> | undefined): boolean {
  const l = labels ?? {};
  return requirements.every((r) => {
    const has = Object.hasOwn(l, r.key);
    const v = l[r.key];
    switch (r.op) {
      case "exists": return has;
      case "absent": return !has;
      case "=": case "in": return has && r.values.includes(v!);
      case "!=": case "notin": return !has || !r.values.includes(v!);
      case ">": return has && Number(v) > Number(r.values[0]);
      case "<": return has && Number(v) < Number(r.values[0]);
    }
    return false;
  });
}
