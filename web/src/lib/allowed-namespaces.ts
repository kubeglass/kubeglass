// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The most allowed namespaces a cluster takes: as many as the server reads
 * in a request's namespaces (Images, Rollouts, Rightsizing, Certificates,
 * Timeline and search, which answer 400 to more) and keeps in a user's
 * cluster settings.
 */
export const MAX_ALLOWED_NAMESPACES = 100;

const used = new WeakMap<readonly string[], string[]>();

/**
 * The allowed namespaces the web uses of those saved: the first
 * MAX_ALLOWED_NAMESPACES, for a list the browser kept from before the
 * limit. The same list gives the same array, as store selectors need.
 */
export function usedAllowedNamespaces<T extends readonly string[] | undefined>(saved: T): T | string[] {
  if (!saved || saved.length <= MAX_ALLOWED_NAMESPACES) return saved;
  let cut = used.get(saved);
  if (!cut) {
    cut = saved.slice(0, MAX_ALLOWED_NAMESPACES);
    used.set(saved, cut);
  }
  return cut;
}
