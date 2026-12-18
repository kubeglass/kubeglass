// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Edits from the YAML editors (the YAML tab, the dock's YAML tab) and the
 * small edit dialogs. Each goes to PUT .../yaml with the YAML it started
 * from, so the server sends only what changed, as a patch, as kubectl edit
 * does (internal/api/yaml_edit.go): a controller writing status meanwhile
 * doesn't make the edit fail. When the object changed a field the edit
 * changes too, the server names the fields and sends the object as it is
 * now, and the edit's other changes moved onto it.
 */
import { dump, load } from "js-yaml";

import { t } from "@/i18n";
import { apiClient, ApiError } from "@/lib/api";
import { errorReason } from "@/lib/error-reason";
import { readManifest } from "@/lib/manifest";

/** An object as the editors show it. */
export function objectYaml(obj: unknown): string {
  return dump(obj, { lineWidth: -1, noRefs: true });
}

/** The object changed fields since the editor loaded it that the edit changes too. */
export interface EditConflict {
  /** The fields, as people read them: spec.replicas, spec.template.spec.containers[name=web].image. */
  fields: string[];
  /** The object as it is now, as YAML. */
  live: string;
  /** The object as it is now with the edit's other changes on it, as YAML. */
  rebased: string;
}

export interface EditRequest {
  /** The edited YAML (or JSON). */
  yaml: string;
  /** What the edit started from, as the editor loaded it. */
  base: string;
  /** Saves even where the object changed the same fields; the edit's values win. */
  overwrite?: boolean;
}

/** The conflict a 409 edit_conflict describes; undefined for any other error. */
export function editConflictOf(error: unknown): EditConflict | undefined {
  if (!(error instanceof ApiError) || error.status !== 409 || error.errorCode !== "edit_conflict") return undefined;
  const body = error.body as { fields?: string[]; live?: unknown; rebased?: unknown } | null;
  if (!body?.live || !body.rebased) return undefined;
  return { fields: body.fields ?? [], live: objectYaml(body.live), rebased: objectYaml(body.rebased) };
}

/**
 * Where the YAML stops parsing, in a sentence that names the line and
 * column, or undefined when it parses. Checked before anything is sent.
 */
export function yamlProblem(text: string): string | undefined {
  const bad = readManifest(text).find((o) => o.error);
  if (!bad) return undefined;
  return t("yamlEdit.parseError", { line: bad.errorLine ?? bad.line, column: bad.errorColumn ?? 1, reason: bad.error });
}

/**
 * Sends an edit to path (an object's .../yaml, with dryRun=true for a dry
 * run). Resolves to the object as saved, or as the server would save it.
 */
export async function sendEdit(path: string, edit: EditRequest, cluster?: string): Promise<unknown> {
  const res = await apiClient.put<{ data?: unknown }>(path, edit, { cluster });
  return res?.data;
}

/** What a dry run that failed says: the server's message and Kubernetes' reason. */
export function dryRunError(error: unknown): { error: string; reason?: string } {
  const message = (error instanceof ApiError && error.serverMessage) || (error instanceof Error && error.message) || t("resourceDetail.validationFailed");
  return { error: message, reason: errorReason(error, message) };
}

/** The edit moved onto the object as it is now, without saving it. */
export async function rebaseEdit(path: string, edit: EditRequest, cluster?: string): Promise<EditConflict> {
  const res = await apiClient.put<{ data?: { live?: unknown; rebased?: unknown; fields?: string[] } }>(path, { ...edit, rebase: true }, { cluster });
  return { fields: res?.data?.fields ?? [], live: objectYaml(res?.data?.live), rebased: objectYaml(res?.data?.rebased) };
}

/** Annotations the controllers write as they roll a workload out. */
const CONTROLLER_ANNOTATIONS = ["deployment.kubernetes.io/revision", "deprecated.daemonset.template.generation"];

/**
 * Whether next changes more than the API server's and controllers' own
 * fields from base (status, resourceVersion, generation, managedFields, a
 * Deployment's revision): something an edit could collide with.
 */
export function changedBeyondStatus(base: string, next: string): boolean {
  if (base === next) return false;
  const strip = (text: string): string => {
    try {
      const obj = load(text) as Record<string, unknown> | null;
      if (!obj || typeof obj !== "object") return text;
      const copy: Record<string, unknown> = { ...obj };
      delete copy.status;
      if (copy.metadata && typeof copy.metadata === "object") {
        const metadata = { ...(copy.metadata as Record<string, unknown>) };
        for (const k of ["resourceVersion", "generation", "managedFields"]) delete metadata[k];
        if (metadata.annotations && typeof metadata.annotations === "object") {
          const annotations = { ...(metadata.annotations as Record<string, unknown>) };
          for (const k of CONTROLLER_ANNOTATIONS) delete annotations[k];
          metadata.annotations = annotations;
        }
        copy.metadata = metadata;
        if (Object.keys(metadata).length === 0) delete copy.metadata;
      }
      return canonical(copy);
    } catch {
      return text;
    }
  };
  return strip(base) !== strip(next);
}

/** JSON with every object's keys in order, so the same object reads the same. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}
