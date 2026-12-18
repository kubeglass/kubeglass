// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The create dialog's list of objects, from the text or from the API server's results. */
import { t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import type { KindDef } from "@/kinds/types";
import type { ApplyResponse, ApplyResult } from "@/lib/apply";
import { objectIdentity, type readManifest } from "@/lib/manifest";

/** One object in the dialog's list. */
export interface ObjectRow {
  key: string;
  /** Index into the results, once there are results. */
  index: number;
  /** The YAML document, counting from 0. */
  document: number;
  line: number;
  kind: string;
  name: string;
  /** Where it goes: a namespace, cluster-wide, or not known (no kind, or an error before the kind was found). */
  scope: "namespaced" | "cluster" | "unknown";
  namespace: string;
  /** The namespace is the dialog's because the object names none. */
  namespaceDefaulted: boolean;
  /** Why the text can't be applied, before asking the server; yamlError when it doesn't parse. */
  error?: string;
  yamlError?: boolean;
  result?: ApplyResult;
  /** The object's page, after it was applied. */
  href?: string;
}

/** Whether the object was applied, or would be. */
export function resultSucceeded(r: ApplyResult): boolean {
  return r.action !== "error" && r.action !== "skipped";
}

/**
 * The rows of the object list: the server's results once it answered for
 * this text, before that what the dialog reads from the text itself.
 */
export function objectRows(
  objects: ReturnType<typeof readManifest>,
  response: ApplyResponse | undefined,
  registry: { forObject(apiVersion: string | undefined, kind: string): KindDef | undefined },
  namespace: string,
): ObjectRow[] {
  if (response) {
    return response.results.map((r, i) => ({
      key: `r${i}`,
      index: i,
      document: r.document,
      line: r.line,
      kind: r.kind ?? "",
      name: r.name ?? "",
      scope: r.namespace ? "namespaced" : resultSucceeded(r) ? "cluster" : "unknown",
      namespace: r.namespace ?? "",
      namespaceDefaulted: !!r.namespaceDefaulted,
      result: r,
      href: resultSucceeded(r) && r.kind && r.name && !response.dryRun ? hrefFor({ apiVersion: r.apiVersion, kind: r.kind, namespace: r.namespace, name: r.name }) : undefined,
    }));
  }
  // Kinds the manifest's own CustomResourceDefinitions define, with their scope.
  const crdScopes = new Map<string, boolean>();
  for (const o of objects) {
    const spec = (o.object?.spec ?? {}) as { group?: string; scope?: string; names?: { kind?: string } };
    if (o.object?.kind === "CustomResourceDefinition" && spec.group && spec.names?.kind) crdScopes.set(`${spec.group}/${spec.names.kind}`, spec.scope !== "Cluster");
  }
  return objects.map((o, i) => {
    const id = objectIdentity(o.object);
    const group = id.apiVersion.includes("/") ? id.apiVersion.split("/")[0] : "";
    const known = id.apiVersion && id.kind ? registry.forObject(id.apiVersion, id.kind)?.namespaced ?? crdScopes.get(`${group}/${id.kind}`) : undefined;
    // A kind the cluster doesn't have yet is most likely namespaced.
    const namespaced = id.apiVersion && id.kind ? known ?? true : !!id.namespace;
    const defaulted = namespaced && !id.namespace;
    return {
      key: `o${i}`,
      index: i,
      document: o.document,
      line: o.errorLine ?? o.line,
      kind: id.kind,
      name: id.name || (id.generateName ? `${id.generateName}…` : ""),
      scope: namespaced ? "namespaced" : known === false ? "cluster" : "unknown",
      namespace: namespaced ? id.namespace || namespace : "",
      namespaceDefaulted: defaulted,
      error: o.error ?? (o.object && (!id.apiVersion || !id.kind) ? t("createResource.needsKind") : undefined),
      yamlError: !!o.error,
    };
  });
}
