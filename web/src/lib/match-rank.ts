// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * How well a name matches what was typed, lower first: the name itself,
 * then names that start with it, then names that have it inside, then the
 * rest (a fuzzy match). The pickers put the best match first, where Enter
 * takes it: "shop" picks shop before shop-staging.
 */
export function matchRank(name: string, query: string): number {
  const q = query.trim().toLowerCase();
  const n = name.toLowerCase();
  if (!q || n === q) return 0;
  if (n.startsWith(q)) return 1;
  return n.includes(q) ? 2 : 3;
}
