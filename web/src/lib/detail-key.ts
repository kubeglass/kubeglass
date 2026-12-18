// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The cache key of an object's page, by its API group and resource, so
 * objects of two kinds with one namespace and name (Flux's Kustomization
 * and GitRepository flux-system/podinfo) never share one. namespace is ""
 * for a cluster-scoped object. Watches and changes that update or reload
 * the page's object use it too.
 */
export function detailQueryKey(group: string, resource: string, namespace: string, name: string): readonly unknown[] {
  return ["resource-detail", group, resource, namespace, name];
}

/**
 * The cache key of the server's summary of an object's page (its state
 * and problem, for the header and the banner). The page's fetch stores
 * it, and watch events that replace the object replace it too.
 */
export function summaryQueryKey(group: string, resource: string, namespace: string, name: string): readonly unknown[] {
  return ["object-summary", group, resource, namespace, name];
}
