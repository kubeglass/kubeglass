// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * POST /api/v1/apply in demo mode: every object is checked against the
 * sample objects, so the create dialog shows created, configured and
 * unchanged results and a dry run's diff. Nothing is stored.
 */
import { currentRegistry } from "@/kinds/registry";
import { ApiError } from "@/lib/api";
import type { ApplyResponse, ApplyResult } from "@/lib/apply";
import { objectIdentity, readManifest } from "@/lib/manifest";

type Obj = Record<string, unknown>;

const isMap = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** An applied object merged into the live one, maps merged and lists replaced: a rough Server-Side Apply. */
function merged(live: Obj, applied: Obj): Obj {
  const out: Obj = { ...live };
  for (const [k, v] of Object.entries(applied)) out[k] = isMap(v) && isMap(live[k]) ? merged(live[k], v) : v;
  return out;
}

/** JSON with sorted keys, to compare objects whatever their key order. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Obj)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/**
 * The demo answer to an apply. find returns a sample object by API path, or
 * throws when there is none.
 */
export function demoApply(body: unknown, query: URLSearchParams, find: (path: string) => unknown): ApplyResponse {
  const { yaml = "", namespace = "default" } = (body ?? {}) as { yaml?: string; namespace?: string };
  const dryRun = query.get("dryRun") === "true";
  const results: ApplyResult[] = readManifest(yaml).map((o) => {
    const res: ApplyResult = { document: o.document, item: o.item, line: o.errorLine ?? o.line, action: "error" };
    if (o.error || !o.object) return { ...res, message: o.error };
    const id = objectIdentity(o.object);
    Object.assign(res, { apiVersion: id.apiVersion, kind: id.kind, name: id.name });
    if (!id.apiVersion || !id.kind) return { ...res, message: "apiVersion and kind are required" };
    if (!id.name) return { ...res, message: "metadata.name is required" };
    const kind = currentRegistry().forObject(id.apiVersion, id.kind);
    if (!kind) return { ...res, message: `this cluster has no kind "${id.kind}" in "${id.apiVersion}"; install its CustomResourceDefinition first, or put it in this manifest` };
    if (kind.namespaced) {
      res.namespace = id.namespace || namespace;
      res.namespaceDefaulted = !id.namespace;
    }
    let live: Obj | undefined;
    try {
      const path = kind.namespaced ? `/api/v1/namespaces/${res.namespace}/${kind.resource}/${id.name}` : `/api/v1/cluster/${kind.resource}/${id.name}`;
      const data = (find(path) as { data?: unknown } | undefined)?.data;
      if (data && !Array.isArray(data) && objectIdentity(data as Obj).name === id.name) live = data as Obj;
    } catch {
      // Not among the sample objects.
    }
    if (!live) return { ...res, action: "created" };
    const after = merged(live, o.object);
    if (stable(after) === stable(live)) return { ...res, action: "unchanged" };
    return { ...res, action: "configured", ...(dryRun ? { before: live, after } : {}) };
  });
  if (results.length === 0) throw new ApiError(400, "Bad Request", { error: "no_objects", message: "the YAML holds no Kubernetes objects" });
  const response: ApplyResponse = { dryRun, results, failed: results.filter((r) => r.action === "error").length };
  if (results.length > 0 && response.failed === results.length) {
    throw new ApiError(422, "Unprocessable Entity", { error: "apply_failed", message: results[0]!.message, data: response });
  }
  return response;
}
