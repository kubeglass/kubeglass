// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A CustomResourceDefinition read for its page: its versions, and each
 * version's openAPIV3Schema as a flat list of fields (in the order the
 * schema has them, each with its path, type and description) that a tree
 * can show and a search can filter.
 */

export interface JsonSchema {
  type?: string;
  description?: string;
  format?: string;
  pattern?: string;
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  nullable?: boolean;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  additionalProperties?: JsonSchema | boolean;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  "x-kubernetes-int-or-string"?: boolean;
  "x-kubernetes-preserve-unknown-fields"?: boolean;
  "x-kubernetes-embedded-resource"?: boolean;
  "x-kubernetes-list-type"?: string;
  "x-kubernetes-map-type"?: string;
  "x-kubernetes-validations"?: { rule?: string; message?: string }[];
}

export interface PrinterColumn {
  name?: string;
  type?: string;
  jsonPath?: string;
  description?: string;
  format?: string;
  priority?: number;
}

export interface CrdVersion {
  name: string;
  served?: boolean;
  storage?: boolean;
  deprecated?: boolean;
  deprecationWarning?: string;
  schema?: { openAPIV3Schema?: JsonSchema };
  additionalPrinterColumns?: PrinterColumn[];
  subresources?: { status?: object; scale?: { specReplicasPath?: string; statusReplicasPath?: string; labelSelectorPath?: string } };
}

export interface Crd {
  metadata?: { name?: string; annotations?: Record<string, string> };
  spec?: {
    group?: string;
    names?: { kind?: string; plural?: string; singular?: string; listKind?: string; shortNames?: string[]; categories?: string[] };
    scope?: string;
    versions?: CrdVersion[];
    conversion?: {
      strategy?: string;
      webhook?: { clientConfig?: { url?: string; service?: { namespace?: string; name?: string; path?: string; port?: number } }; conversionReviewVersions?: string[] };
    };
  };
  status?: {
    conditions?: { type?: string; status?: string; reason?: string; message?: string; lastTransitionTime?: string }[];
    storedVersions?: string[];
  };
}

/** The version people read first: the storage version, else the first served one. */
export function defaultVersion(crd: Crd): string | undefined {
  const versions = crd.spec?.versions ?? [];
  return (versions.find((v) => v.storage) ?? versions.find((v) => v.served !== false) ?? versions[0])?.name;
}

/** Stored versions the API server no longer stores in: objects still to migrate. */
export function staleStoredVersions(crd: Crd): string[] {
  const storage = (crd.spec?.versions ?? []).find((v) => v.storage)?.name;
  return (crd.status?.storedVersions ?? []).filter((v) => v !== storage);
}

export interface SchemaField {
  /** kubectl explain's path below the kind: "spec.template.spec.containers.name". */
  path: string;
  name: string;
  /** 0 for the fields at the top of the object. */
  depth: number;
  parent?: string;
  type: string;
  required: boolean;
  description?: string;
  enum?: string[];
  default?: string;
  /** Format, pattern, bounds and the x-kubernetes markers, in words kubectl explain would use. */
  notes: string[];
  hasChildren: boolean;
}

/** Deeper than this a schema is cut off; CRD schemas don't recurse, so it's only a guard. */
const MAX_DEPTH = 40;

const isObject = (s: JsonSchema | boolean | undefined): s is JsonSchema => !!s && typeof s === "object";

/** A field's type as kubectl explain prints it: string, integer, []object, map[string]string, int-or-string. */
export function schemaType(s: JsonSchema): string {
  if (s["x-kubernetes-int-or-string"]) return "int-or-string";
  if (s.type === "array") return `[]${s.items ? schemaType(s.items) : "Object"}`;
  if ((s.type === "object" || !s.type) && isObject(s.additionalProperties)) return `map[string]${schemaType(s.additionalProperties)}`;
  if (s.type) return s.type;
  if (s.anyOf || s.oneOf) return (s.anyOf ?? s.oneOf)!.map((x) => schemaType(x)).join(" | ");
  return s["x-kubernetes-preserve-unknown-fields"] ? "object" : "any";
}

const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

function notesOf(s: JsonSchema): string[] {
  const notes: string[] = [];
  if (s.format) notes.push(`format: ${s.format}`);
  if (s.pattern) notes.push(`pattern: ${s.pattern}`);
  if (s.minimum !== undefined) notes.push(`minimum: ${s.minimum}`);
  if (s.maximum !== undefined) notes.push(`maximum: ${s.maximum}`);
  if (s.minLength !== undefined) notes.push(`minLength: ${s.minLength}`);
  if (s.maxLength !== undefined) notes.push(`maxLength: ${s.maxLength}`);
  if (s.minItems !== undefined) notes.push(`minItems: ${s.minItems}`);
  if (s.maxItems !== undefined) notes.push(`maxItems: ${s.maxItems}`);
  if (s.nullable) notes.push("nullable");
  if (s["x-kubernetes-preserve-unknown-fields"]) notes.push("preserve-unknown-fields");
  if (s["x-kubernetes-embedded-resource"]) notes.push("embedded-resource");
  if (s["x-kubernetes-list-type"]) notes.push(`list-type: ${s["x-kubernetes-list-type"]}`);
  if (s["x-kubernetes-map-type"]) notes.push(`map-type: ${s["x-kubernetes-map-type"]}`);
  for (const v of s["x-kubernetes-validations"] ?? []) if (v.rule) notes.push(`rule: ${v.rule}`);
  return notes;
}

/** The schema whose properties are a field's children: itself, its items, or its map values. */
function childrenOf(s: JsonSchema): JsonSchema | undefined {
  if (s.properties) return s;
  if (s.type === "array" && s.items) return childrenOf(s.items);
  if (isObject(s.additionalProperties)) return childrenOf(s.additionalProperties);
  return undefined;
}

/** Every field of a schema, parents before their children, in the schema's order. */
export function flattenSchema(root: JsonSchema | undefined): SchemaField[] {
  const out: SchemaField[] = [];
  const walk = (s: JsonSchema, parent: string | undefined, depth: number) => {
    if (depth > MAX_DEPTH) return;
    const required = new Set(s.required ?? []);
    for (const [name, field] of Object.entries(s.properties ?? {})) {
      const path = parent ? `${parent}.${name}` : name;
      // An array's or a map's own description and enum are on its items when it has none.
      const leaf = field.type === "array" && field.items ? field.items : field;
      const kids = childrenOf(field);
      out.push({
        path,
        name,
        depth,
        parent,
        type: schemaType(field),
        required: required.has(name),
        description: field.description ?? (leaf !== field ? leaf.description : undefined),
        ...((field.enum ?? leaf.enum) && { enum: (field.enum ?? leaf.enum)!.map(text) }),
        ...(field.default !== undefined && { default: text(field.default) }),
        notes: notesOf(field),
        hasChildren: !!kids && Object.keys(kids.properties ?? {}).length > 0,
      });
      if (kids) walk(kids, path, depth + 1);
    }
  };
  if (root) walk(root, undefined, 0);
  return out;
}

/**
 * The fields a search finds (by name, path or description, any case) and
 * the fields above them, which must show for them to.
 */
export function searchSchema(fields: readonly SchemaField[], query: string): { matches: Set<string>; keep: Set<string> } {
  const q = query.trim().toLowerCase();
  const matches = new Set<string>();
  const keep = new Set<string>();
  if (!q) return { matches, keep };
  const byPath = new Map(fields.map((f) => [f.path, f]));
  for (const f of fields) {
    if (f.path.toLowerCase().includes(q) || f.description?.toLowerCase().includes(q) || f.enum?.some((e) => e.toLowerCase().includes(q))) {
      matches.add(f.path);
      for (let p = f.parent; p && !keep.has(p); p = byPath.get(p)?.parent) keep.add(p);
      keep.add(f.path);
    }
  }
  return { matches, keep };
}

/**
 * The fields to show, in order: with no search, those whose parents are
 * all open; with a search, what it found and the fields above, plus the
 * children of found fields the user opens.
 */
export function visibleFields(fields: readonly SchemaField[], open: ReadonlySet<string>, search?: { matches: Set<string>; keep: Set<string> }): SchemaField[] {
  const shown = new Set<string>();
  const underMatch = new Set<string>();
  const out: SchemaField[] = [];
  for (const f of fields) {
    let show: boolean;
    if (!search) {
      show = !f.parent || (shown.has(f.parent) && open.has(f.parent));
    } else {
      show = search.keep.has(f.path) || (!!f.parent && shown.has(f.parent) && underMatch.has(f.parent) && open.has(f.parent));
    }
    if (!show) continue;
    shown.add(f.path);
    if (search?.matches.has(f.path) || (f.parent && underMatch.has(f.parent))) underMatch.add(f.path);
    out.push(f);
  }
  return out;
}
