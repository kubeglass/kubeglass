// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What the list filter understands, the way k9s reads its filter:
 *
 *   web              rows whose name, status or a visible column has "web"
 *   !Running         rows without it
 *   /^api-\d+$/      a regular expression, case-insensitive; a term with
 *                    regex characters (api.*canary) is one too, and is
 *                    matched as text when it isn't a valid expression
 *   app=web          a label equals (app!=web: doesn't), checked here
 *   -l env in (a,b)  a label selector as kubectl takes it, sent to the API
 *                    server; it takes the rest of the input
 *   -f agw           a fuzzy match on the name: a, g and w in that order
 *   10.42.0.17:8080  an address, without its port, as a whole: it doesn't
 *                    match 10.42.0.170; pasted with other words, as in a
 *                    log line ("dial tcp 10.42.0.17:8080: connection
 *                    refused"), only its addresses count, any of them
 */
import type { Row } from "@/kinds/types";
import { parseSelectorString } from "@/lib/selector";

export type FilterTerm =
  | { type: "text"; value: string; not: boolean }
  /** Any of these addresses, each as a whole. */
  | { type: "address"; values: string[] }
  | { type: "regex"; re: RegExp; not: boolean }
  | { type: "label"; key: string; op: "=" | "!="; value: string }
  | { type: "fuzzy"; value: string };

/** How the filter reads, for the chips in the filter box. */
export type FilterMode = "selector" | "fuzzy" | "regex" | "labels" | "not";

export interface ParsedFilter {
  /** Checked here, against each row. */
  terms: FilterTerm[];
  /** The -l selector, normalized, when it is valid: the API server applies it. */
  selector?: string;
  /** The part of the -l selector that isn't valid. */
  selectorError?: string;
  modes: FilterMode[];
}

/** An IPv4 address, with a port or not, not part of a longer number; or an IPv6 one in brackets. */
const ADDRESS = /(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?(?![\d.])|\[([0-9a-fA-F:]+)\](?::\d{1,5})?/g;

/** The addresses in text, without their ports. */
function addressesIn(text: string): string[] {
  return [...text.matchAll(ADDRESS)].map((m) => (m[1] ?? m[2]!).toLowerCase());
}

/** Characters that make a term a regular expression; a dot alone doesn't (names have dots). */
const REGEX_CHARS = /[\\^$*+?()[\]{}|]/;

/** A regular expression from the user's text, or undefined when it isn't one. */
function regex(source: string): RegExp | undefined {
  try {
    // Per line: the row's text has each field on its own line, so ^ and $ anchor a name.
    return new RegExp(source, "im");
  } catch {
    return undefined;
  }
}

/** Takes `-flag rest` out of the query: the rest of the input after the flag, and what was before it. */
function takeFlag(query: string, flag: string): { before: string; value: string } | undefined {
  const m = new RegExp(`(?:^|\\s)${flag}(?:\\s+|$)`).exec(query);
  if (!m) return undefined;
  return { before: query.slice(0, m.index), value: query.slice(m.index + m[0].length).trim() };
}

export function parseFilter(query: string): ParsedFilter {
  const terms: FilterTerm[] = [];
  const modes = new Set<FilterMode>();
  const out: ParsedFilter = { terms, modes: [] };
  let rest = query.trim();

  // -l takes the rest of the input: a selector may have spaces, as in "env in (a, b)".
  const l = takeFlag(rest, "-l");
  if (l) {
    rest = l.before;
    modes.add("selector");
    // Checked before it goes to the API server: written out plainly, or the first requirement that isn't valid.
    if (l.value) {
      const parsed = parseSelectorString(l.value);
      if ("selector" in parsed) out.selector = parsed.selector;
      else out.selectorError = parsed.error;
    }
  }
  const f = takeFlag(rest, "-f");
  if (f) {
    rest = f.before;
    modes.add("fuzzy");
    const value = f.value.replace(/\s+/g, "").toLowerCase();
    if (value) terms.push({ type: "fuzzy", value });
  }

  const tokens = rest.split(/\s+/).filter(Boolean);
  // A line pasted from a log or an error, an address among plain words:
  // the pods it names are found by their addresses, not by the words.
  const plain = (token: string) => addressesIn(token).length === 0 && !/[=!/]/.test(token);
  if (addressesIn(rest).length > 0 && tokens.some(plain)) {
    terms.push({ type: "address", values: [...new Set(addressesIn(rest))] });
    out.modes = [...modes];
    return out;
  }
  for (const token of tokens) {
    // An address, with its port or in a URL: the address, as a whole.
    const addresses = /^!/.test(token) ? [] : addressesIn(token);
    if (addresses.length === 1 && !/[=/]/.test(token.replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, ""))) {
      terms.push({ type: "address", values: addresses });
      continue;
    }
    // A /regex/ keeps its commas; elsewhere a comma separates terms (app=web,tier=api).
    for (const raw of /^!?\/.+\/$/.test(token) ? [token] : token.split(",")) {
      const not = raw.length > 1 && raw.startsWith("!");
      const body = not ? raw.slice(1) : raw;
      if (!body) continue;
      const label = /^([^=!/\s][^=!\s]*)(!=|==|=)(.*)$/.exec(body);
      if (label) {
        const op = label[2] === "!=" ? "!=" : "=";
        terms.push({ type: "label", key: label[1]!, op: not ? (op === "=" ? "!=" : "=") : op, value: label[3]! });
        modes.add("labels");
        continue;
      }
      const slashed = /^\/(.+)\/$/.exec(body)?.[1];
      const re = slashed !== undefined ? regex(slashed) : REGEX_CHARS.test(body) ? regex(body) : undefined;
      if (re) {
        terms.push({ type: "regex", re, not });
        modes.add("regex");
      } else {
        terms.push({ type: "text", value: (slashed ?? body).toLowerCase(), not });
      }
      if (not) modes.add("not");
    }
  }
  out.modes = [...modes];
  return out;
}

/** Whether text holds address as a whole: 10.42.0.2 isn't in 10.42.0.20. */
function hasAddress(text: string, address: string): boolean {
  for (let at = text.indexOf(address); at >= 0; at = text.indexOf(address, at + 1)) {
    const before = text[at - 1] ?? "";
    const after = text[at + address.length] ?? "";
    const part = address.includes(":") ? /[0-9a-f:]/ : /[\d.]/;
    if (!part.test(before) && !part.test(after)) return true;
  }
  return false;
}

/** Whether the letters of query appear in text in order (case-insensitive), as fzf and k9s's -f match. */
export function fuzzyMatch(query: string, text: string): boolean {
  const t = text.toLowerCase();
  let at = 0;
  for (const c of query) {
    at = t.indexOf(c, at);
    if (at < 0) return false;
    at++;
  }
  return true;
}

/**
 * Whether a row passes every term. text is the row's searchable text,
 * lowercased (rowText); name is what a fuzzy term matches.
 */
export function matchesFilter(row: Row, terms: readonly FilterTerm[], text: string, name = row.obj.metadata.name): boolean {
  const labels = row.obj.metadata.labels ?? {};
  for (const term of terms) {
    switch (term.type) {
      case "text":
        if (text.includes(term.value) === term.not) return false;
        break;
      case "regex":
        if (term.re.test(text) === term.not) return false;
        break;
      case "address":
        if (!term.values.some((a) => hasAddress(text, a))) return false;
        break;
      case "label": {
        const equal = Object.hasOwn(labels, term.key) && labels[term.key] === term.value;
        if (equal !== (term.op === "=")) return false;
        break;
      }
      case "fuzzy":
        if (!fuzzyMatch(term.value, name)) return false;
        break;
    }
  }
  return true;
}
