// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * How well what was typed matches a name, so the palette lists the best
 * match first: the whole name, then the start of it, then the start of a
 * word in it, then anywhere in it, then its letters in order.
 */

export const Tier = {
  Exact: 0,
  Prefix: 1,
  WordStart: 2,
  Contains: 3,
  Subsequence: 4,
} as const;
export type Tier = (typeof Tier)[keyof typeof Tier];

/** A match: its tier, then within a tier lower is better. */
export interface Rank {
  tier: Tier;
  score: number;
}

/** Characters that start a new word: "api-gateway", "Resource quotas", "ns/name", "cert-manager.io". */
const WORD_BREAK = /[\s\-_./:·]+/;

/** Where a word starts in text, for text already lowercased. */
function wordStarts(text: string): number[] {
  const starts = [0];
  for (let i = 1; i < text.length; i++) {
    if (WORD_BREAK.test(text[i - 1]!) && !WORD_BREAK.test(text[i]!)) starts.push(i);
  }
  return starts;
}

/**
 * The letters of query in text, in order, scored by how close together and
 * how early they are. Undefined when they aren't all there.
 */
function subsequenceScore(query: string, text: string): number | undefined {
  let qi = 0;
  let last = -1;
  let gaps = 0;
  for (let ti = 0; ti < text.length && qi < query.length; ti++) {
    if (text[ti] !== query[qi]) continue;
    if (last >= 0 && ti !== last + 1) gaps++;
    last = ti;
    qi++;
  }
  return qi === query.length ? gaps * 100 + last : undefined;
}

export interface RankOptions {
  /** Match letters in order with gaps ("dpl" for "deployments"). Off for long names, where it finds noise. */
  subsequence?: boolean;
}

/**
 * How text matches query, ignoring case; undefined for no match. Several
 * words in query must each start a word in text ("res quo" finds
 * "Resource quotas").
 */
export function rankText(query: string, text: string, opts: RankOptions = {}): Rank | undefined {
  const q = query.trim().toLowerCase();
  const s = text.toLowerCase();
  if (!q) return { tier: Tier.Exact, score: s.length };
  if (s === q) return { tier: Tier.Exact, score: 0 };
  // Shorter names first within a tier: ":dep" finds "deploy" before "deployments".
  if (s.startsWith(q)) return { tier: Tier.Prefix, score: s.length };
  const starts = wordStarts(s);
  const words = q.split(/\s+/);
  if (words.length > 1) {
    const all = words.every((w) => starts.some((i) => s.startsWith(w, i)));
    return all ? { tier: Tier.WordStart, score: s.length } : undefined;
  }
  const at = starts.find((i) => i > 0 && s.startsWith(q, i));
  if (at !== undefined) return { tier: Tier.WordStart, score: at * 100 + s.length };
  const pos = s.indexOf(q);
  if (pos >= 0) return { tier: Tier.Contains, score: pos * 100 + s.length };
  if (!opts.subsequence) return undefined;
  const sub = subsequenceScore(q, s);
  return sub === undefined ? undefined : { tier: Tier.Subsequence, score: sub };
}

/** The best rank of query against any of texts. */
export function bestRank(query: string, texts: readonly (string | undefined)[], opts?: RankOptions): Rank | undefined {
  let best: Rank | undefined;
  for (const text of texts) {
    if (!text) continue;
    const r = rankText(query, text, opts);
    if (r && (!best || compareRank(r, best) < 0)) best = r;
  }
  return best;
}

/** Orders ranks best first. */
export function compareRank(a: Rank, b: Rank): number {
  return a.tier - b.tier || a.score - b.score;
}

/**
 * The items that match query, best first; items that match equally keep
 * their order. names gives what to match: a label, aliases, keywords.
 */
export function rankItems<T>(items: readonly T[], query: string, names: (item: T) => readonly (string | undefined)[], opts?: RankOptions): T[] {
  if (!query.trim()) return [...items];
  return items
    .map((item, index) => ({ item, index, rank: bestRank(query, names(item), opts) }))
    .filter((x): x is { item: T; index: number; rank: Rank } => x.rank !== undefined)
    .sort((a, b) => compareRank(a.rank, b.rank) || a.index - b.index)
    .map((x) => x.item);
}
