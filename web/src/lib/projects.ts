// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Projects: namespaces that carry the same kubeglass.io/project label, so
 * a team's namespaces are one thing to look at. Namespaces Headlamp put in
 * a project (headlamp.dev/project-id) count too; KubeGlass's own label
 * wins where both are set. POST /api/v1/projects/apply changes the labels
 * (internal/api/project_handlers.go).
 */
import { t } from "@/i18n";

export const PROJECT_LABEL = "kubeglass.io/project";
export const HEADLAMP_PROJECT_LABEL = "headlamp.dev/project-id";

interface NamespaceLike {
  metadata: { name: string; labels?: Record<string, string>; creationTimestamp?: string };
  status?: { phase?: string };
}

export interface Project {
  name: string;
  /** Its namespaces, by name. */
  namespaces: string[];
  /** Namespaces only Headlamp's label puts in it. */
  fromHeadlamp: string[];
  /** When its oldest namespace was made. */
  created?: string;
}

/** The project a namespace's labels put it in, and whether only Headlamp's label says so. */
export function projectOf(labels: Record<string, string> | undefined): { name: string; headlamp: boolean } | undefined {
  const own = labels?.[PROJECT_LABEL];
  if (own) return { name: own, headlamp: false };
  const headlamp = labels?.[HEADLAMP_PROJECT_LABEL];
  return headlamp ? { name: headlamp, headlamp: true } : undefined;
}

/**
 * What asking for a namespace by name (GET /api/v1/namespaces/{name})
 * said: the namespace, that the user may not read it (403) or that it is
 * gone (404), or the error of a request that didn't get through. Each is
 * an answer to keep while asking again, so a namespace isn't "on its way"
 * again every time it is asked about.
 */
export type NamespaceRead<N> = { namespace: N } | { status: 403 | 404 } | { error: Error };

/** One namespace's last answer, undefined until the first comes. */
export interface NamespaceAnswer<N> {
  data?: NamespaceRead<N>;
}

/**
 * What asking for namespaces one at a time found, for a user who may not
 * list them: those read, and the others by why not.
 */
export interface NamedNamespaces<N> {
  /** The namespaces that came, in the order asked. */
  read: N[];
  /** Those the user may not read (403). */
  refused: string[];
  /** Those the cluster doesn't have (404). */
  missing: string[];
  /** Those whose request failed otherwise. */
  failed: string[];
  /** Those whose first answer hasn't come. */
  loading: string[];
  /** The first of the failed ones' errors. */
  error: Error | null;
}

/** The last answers for names, asked one at a time, as one result. */
export function mergeNamedNamespaces<N>(names: readonly string[], answers: readonly NamespaceAnswer<N>[]): NamedNamespaces<N> {
  const out: NamedNamespaces<N> = { read: [], refused: [], missing: [], failed: [], loading: [], error: null };
  names.forEach((name, i) => {
    const read = answers[i]?.data;
    if (!read) out.loading.push(name);
    else if ("namespace" in read) out.read.push(read.namespace);
    else if ("status" in read) (read.status === 403 ? out.refused : out.missing).push(name);
    else {
      out.failed.push(name);
      out.error ??= read.error;
    }
  });
  return out;
}

/** The projects the namespaces make, by name. */
export function projectsFrom(namespaces: readonly NamespaceLike[]): Project[] {
  const byName = new Map<string, Project>();
  for (const ns of namespaces) {
    const p = projectOf(ns.metadata.labels);
    if (!p) continue;
    let project = byName.get(p.name);
    if (!project) {
      project = { name: p.name, namespaces: [], fromHeadlamp: [] };
      byName.set(p.name, project);
    }
    project.namespaces.push(ns.metadata.name);
    if (p.headlamp) project.fromHeadlamp.push(ns.metadata.name);
    const created = ns.metadata.creationTimestamp;
    if (created && (!project.created || created < project.created)) project.created = created;
  }
  for (const p of byName.values()) {
    p.namespaces.sort();
    p.fromHeadlamp.sort();
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const PROJECT_NAME = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;

/** Why a project name can't be a label value, or undefined when it can. */
export function projectNameProblem(name: string): string | undefined {
  if (!name) return t("projects.form.nameRequired");
  return PROJECT_NAME.test(name) ? undefined : t("projects.form.nameInvalid");
}

export function projectHref(name: string): string {
  return `/projects/${encodeURIComponent(name)}`;
}

/** POST /api/v1/projects/apply. */
export interface ProjectApplyRequest {
  project: string;
  add?: string[];
  create?: string[];
  remove?: string[];
}

export interface ProjectResult {
  namespace: string;
  action: "create" | "label" | "unlabel" | "unchanged" | "error";
  change: "create" | "add" | "remove";
  before?: Record<string, string>;
  after?: Record<string, string>;
  fromProject?: string;
  message?: string;
  reason?: string;
}

export interface ProjectApplyResponse {
  dryRun: boolean;
  project: string;
  results: ProjectResult[];
  failed: number;
}

/**
 * The requests that take a project from the namespaces it has (`current`)
 * to `wanted` (existing namespaces) plus `created` (new ones). Namespaces
 * that leave are taken out first, from the project they were in; a rename
 * then moves every one that stays to the new name.
 */
export function projectPlan(input: { name: string; previousName?: string; current: readonly string[]; wanted: readonly string[]; created: readonly string[] }): ProjectApplyRequest[] {
  const renamed = !!input.previousName && input.previousName !== input.name;
  const wanted = new Set(input.wanted);
  const dropped = input.current.filter((ns) => !wanted.has(ns)).sort();
  const add = input.wanted.filter((ns) => renamed || !input.current.includes(ns)).sort();
  const created = [...input.created].sort();
  const plan: ProjectApplyRequest[] = [];
  if (dropped.length) plan.push({ project: input.previousName ?? input.name, remove: dropped });
  if (add.length || created.length) plan.push({ project: input.name, ...(add.length ? { add } : {}), ...(created.length ? { create: created } : {}) });
  return plan;
}
