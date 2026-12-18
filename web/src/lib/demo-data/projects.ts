// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Projects in demo mode: the storefront team's namespaces and the platform
 * team's, one of them put there by Headlamp's label. POST
 * /api/v1/projects/apply changes the labels until the page reloads, and
 * namespaces it creates join the list.
 */
import type { ProjectApplyRequest, ProjectApplyResponse, ProjectResult } from "@/lib/projects";
import { HEADLAMP_PROJECT_LABEL, PROJECT_LABEL } from "@/lib/projects";

import { envelope } from "./helpers";

const labels = new Map<string, Record<string, string>>([
  ["production", { [PROJECT_LABEL]: "storefront" }],
  ["staging", { [PROJECT_LABEL]: "storefront" }],
  ["dev", { [PROJECT_LABEL]: "storefront" }],
  ["monitoring", { [PROJECT_LABEL]: "platform" }],
  ["ingress-nginx", { [PROJECT_LABEL]: "platform" }],
  ["cert-manager", { [HEADLAMP_PROJECT_LABEL]: "platform" }],
]);
const created: string[] = [];
/** When each namespace made in the demo was made. */
const createdAt = new Map<string, string>();

/** The project labels of a demo namespace. */
export function demoProjectLabels(namespace: string): Record<string, string> {
  return labels.get(namespace) ?? {};
}

/** Namespaces made in the demo, after its own. */
export function demoCreatedNamespaces(): readonly string[] {
  return created;
}

/** When a namespace made in the demo was made; undefined for the demo's own. */
export function demoNamespaceCreatedAt(namespace: string): string | undefined {
  return createdAt.get(namespace);
}

function change(namespaces: readonly string[], req: ProjectApplyRequest, dryRun: boolean): ProjectResult[] {
  const out: ProjectResult[] = [];
  const project = req.project;
  for (const ns of req.create ?? []) {
    if (namespaces.includes(ns)) {
      out.push({ namespace: ns, change: "create", action: "error", reason: "AlreadyExists", message: `namespaces "${ns}" already exists` });
      continue;
    }
    if (!dryRun) {
      created.push(ns);
      createdAt.set(ns, new Date().toISOString());
      labels.set(ns, { [PROJECT_LABEL]: project });
    }
    out.push({ namespace: ns, change: "create", action: "create", after: { "kubernetes.io/metadata.name": ns, [PROJECT_LABEL]: project } });
  }
  for (const [list, add] of [[req.add ?? [], true], [req.remove ?? [], false]] as const) {
    for (const ns of list) {
      const res: ProjectResult = { namespace: ns, change: add ? "add" : "remove", action: "unchanged" };
      if (!namespaces.includes(ns)) {
        out.push({ ...res, action: "error", reason: "NotFound", message: `namespaces "${ns}" not found` });
        continue;
      }
      const before: Record<string, string> = { "kubernetes.io/metadata.name": ns, ...demoProjectLabels(ns) };
      const after = { ...before };
      if (add) {
        const from = before[PROJECT_LABEL] ?? before[HEADLAMP_PROJECT_LABEL];
        if (from && from !== project) res.fromProject = from;
        after[PROJECT_LABEL] = project;
        if (HEADLAMP_PROJECT_LABEL in after) after[HEADLAMP_PROJECT_LABEL] = project;
      } else {
        if (after[PROJECT_LABEL] === project) delete after[PROJECT_LABEL];
        if (after[HEADLAMP_PROJECT_LABEL] === project) delete after[HEADLAMP_PROJECT_LABEL];
      }
      const same = JSON.stringify(before) === JSON.stringify(after);
      if (!same) {
        res.action = add ? "label" : "unlabel";
        if (!dryRun) {
          const { "kubernetes.io/metadata.name": _name, ...rest } = after;
          labels.set(ns, rest);
        }
      }
      out.push({ ...res, before, after });
    }
  }
  return out;
}

/** The demo's answer to POST /api/v1/projects/apply. */
export function demoProjectApply(body: unknown, query: URLSearchParams, namespaces: readonly string[]) {
  const req = (body ?? {}) as ProjectApplyRequest;
  const dryRun = query.get("dryRun") === "true";
  const results = change(namespaces, req, dryRun);
  const resp: ProjectApplyResponse = { dryRun, project: req.project, results, failed: results.filter((r) => r.action === "error").length };
  return envelope(resp);
}
