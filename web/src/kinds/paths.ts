// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Addresses of lists and objects:
 *
 *   /resources/<kind>                       list
 *   /resources/<kind>/<namespace>/<name>    namespaced object
 *   /resources/<kind>/<name>                cluster-scoped object
 *
 * <kind> is the registry id (kubectl's resource name).
 */
import { currentRegistry } from "./registry";
import type { KindDef } from "./types";

export const RESOURCES_PATH = "/resources";

const enc = encodeURIComponent;

function withQuery(path: string, query?: Record<string, string | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v) q.set(k, v);
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}

/**
 * A kind's list. fold is the key of a row of Needs attention for several
 * alike objects (internal/problems Alike): the list shows those.
 */
export function listHref(kind: KindDef | string, query?: { ns?: string; q?: string; l?: string; fold?: string }): string {
  const id = typeof kind === "string" ? kind : kind.id;
  return withQuery(`${RESOURCES_PATH}/${enc(id)}`, query);
}

/**
 * An object's page. ctx names its cluster when that isn't the current one
 * (a row of a list that shows several): following the link switches to it
 * first (useUrlScope).
 */
export function objectHref(kind: KindDef, namespace: string | undefined, name: string, query?: { tab?: string; view?: string; ctx?: string }): string {
  const path = kind.namespaced && namespace
    ? `${RESOURCES_PATH}/${enc(kind.id)}/${enc(namespace)}/${enc(name)}`
    : `${RESOURCES_PATH}/${enc(kind.id)}/${enc(name)}`;
  return withQuery(path, query);
}

/** What the detail page needs to show an object of kind (ResourceDetailPage's route). */
export function detailRoute(kind: KindDef, namespace: string | undefined, name: string) {
  return {
    kind: kind.builtin ? kind.kind.toLowerCase() : undefined,
    namespace: kind.namespaced && namespace ? namespace : "_",
    name,
    group: kind.group || "_core",
    resource: kind.resource,
    kindDef: kind,
  };
}

/**
 * The address of an object known by kind name (and apiVersion when there is
 * one, e.g. from an owner reference or an event). Undefined when the kind
 * isn't known yet, so callers can render plain text instead of a dead link.
 */
export function hrefFor(ref: { apiVersion?: string; kind: string; namespace?: string; name: string }, query?: { tab?: string; view?: string }): string | undefined {
  const reg = currentRegistry();
  const k = reg.forObject(ref.apiVersion, ref.kind) ?? reg.resolve(ref.kind);
  return k ? objectHref(k, ref.namespace, ref.name, query) : undefined;
}

/** What a /resources address points at. */
interface ResourceAddress {
  kindName: string;
  namespace?: string;
  name?: string;
}

/** Splits the part of the path after /resources/. */
export function parseResourcePath(rest: string): ResourceAddress | undefined {
  const parts = rest.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts.length === 0 || parts.length > 3) return undefined;
  const [kindName = "", a, b] = parts;
  if (b !== undefined) return { kindName, namespace: a, name: b };
  if (a !== undefined) return { kindName, name: a };
  return { kindName };
}
