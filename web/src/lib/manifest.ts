// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Reading manifests the way POST /api/v1/apply does (internal/api/
 * apply_manifest.go): documents separated by "---" lines, each an object or
 * a List of objects, empty documents left out. The create dialog lists the
 * objects before anything is sent, and the editors mark YAML errors.
 */
import { load, YAMLException } from "js-yaml";

import { t } from "@/i18n";

/** One object of a manifest, or a document that couldn't be read. */
export interface ManifestObject {
  /** The YAML document, counting from 0 and leaving out empty ones. */
  document: number;
  /** Index in a List document. */
  item?: number;
  /** 1-based line where the document's content starts. */
  line: number;
  object?: Record<string, unknown>;
  /** Why the document couldn't be read; errorLine and errorColumn are where. */
  error?: string;
  errorLine?: number;
  errorColumn?: number;
}

const SEPARATOR = /^---(\s+#.*)?$/;

/** Splits a manifest into its objects. */
export function readManifest(text: string): ManifestObject[] {
  const lines = text.split("\n");
  const out: ManifestObject[] = [];
  let document = 0;
  let start = 0;
  const read = (end: number) => {
    const objs = readDocument(lines.slice(start, end), start + 1, document);
    if (objs) {
      out.push(...objs);
      document++;
    }
  };
  lines.forEach((l, i) => {
    if (SEPARATOR.test(l.trimEnd())) {
      read(i);
      start = i + 1;
    }
  });
  read(lines.length);
  return out;
}

/** One document starting at line firstLine; undefined when it is only blank lines and comments. */
function readDocument(lines: string[], firstLine: number, document: number): ManifestObject[] | undefined {
  const offset = lines.findIndex((l) => {
    const s = l.trim();
    return s !== "" && !s.startsWith("#");
  });
  if (offset < 0) return undefined;
  const base: ManifestObject = { document, line: firstLine + offset };
  let value: unknown;
  try {
    value = load(lines.join("\n"));
  } catch (e: unknown) {
    const mark = e instanceof YAMLException ? e.mark : undefined;
    return [{
      ...base,
      error: e instanceof YAMLException ? e.reason || e.message : t("yamlEditor.yamlParseError"),
      errorLine: firstLine + (mark?.line ?? offset),
      errorColumn: (mark?.column ?? 0) + 1,
    }];
  }
  if (value === null || value === undefined) return [];
  if (typeof value !== "object" || Array.isArray(value)) return [{ ...base, error: t("manifest.notAnObject") }];
  const obj = value as Record<string, unknown>;
  if (typeof obj.kind === "string" && obj.kind.endsWith("List") && Array.isArray(obj.items)) {
    return obj.items.map((it: unknown, item) =>
      it && typeof it === "object" && !Array.isArray(it)
        ? { ...base, item, object: it as Record<string, unknown> }
        : { ...base, item, error: t("manifest.itemNotAnObject", { item, kind: obj.kind as string }) });
  }
  return [{ ...base, object: obj }];
}

interface Marker {
  severity: number;
  message: string;
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

/**
 * Editor markers for a manifest: each document's YAML error where the
 * parser found it, and a warning on objects without apiVersion or kind.
 */
export function manifestMarkers(text: string, severity: { Error: number; Warning: number }): Marker[] {
  const markers: Marker[] = [];
  const at = (line: number, column = 1) => ({ startLineNumber: line, startColumn: column, endLineNumber: line, endColumn: column + 1 });
  for (const o of readManifest(text)) {
    if (o.error) {
      markers.push({ severity: severity.Error, message: o.error, ...at(o.errorLine ?? o.line, o.errorColumn) });
      continue;
    }
    if (!o.object) continue;
    if (!("apiVersion" in o.object)) markers.push({ severity: severity.Warning, message: t("yamlEditor.kubernetesResourceShouldHave"), ...at(o.line) });
    if (!("kind" in o.object)) markers.push({ severity: severity.Warning, message: t("yamlEditor.kubernetesResourceShouldHave2"), ...at(o.line) });
  }
  return markers;
}

/** The fields of an object the create dialog shows. */
export function objectIdentity(obj: Record<string, unknown> | undefined): { apiVersion: string; kind: string; name: string; generateName: string; namespace: string } {
  const meta = (obj?.metadata ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return { apiVersion: str(obj?.apiVersion), kind: str(obj?.kind), name: str(meta.name), generateName: str(meta.generateName), namespace: str(meta.namespace) };
}
