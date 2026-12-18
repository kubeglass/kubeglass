// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Small edits to a workload's pod template, as kubectl set image and
 * kubectl set resources make them: the object is read, the containers are
 * changed, and only that change goes back, as a strategic merge patch
 * without a resourceVersion, so the rollout's status writes meanwhile
 * don't make it fail. A pod's own containers are edited the same way; of
 * those, only the images may change while the pod runs.
 */
import { apiClient, P } from "@/lib/api";
import { quantityValue } from "@/lib/quantity";
import { sendEdit } from "@/lib/yaml-edit";
import type { APIEnvelope } from "@/types/kubernetes";

/** Kinds whose pods come from a template KubeGlass can edit, by kind. */
export const TEMPLATE_KINDS: Record<string, { group: string; resource: string }> = {
  Deployment: { group: "apps", resource: "deployments" },
  StatefulSet: { group: "apps", resource: "statefulsets" },
  DaemonSet: { group: "apps", resource: "daemonsets" },
  CronJob: { group: "batch", resource: "cronjobs" },
};

/** The kinds whose containers these edits reach: the template kinds, and a pod itself. */
function editable(kind: string): { group: string; resource: string } | undefined {
  return TEMPLATE_KINDS[kind] ?? (kind === "Pod" ? { group: "", resource: "pods" } : undefined);
}

export interface WorkloadRef {
  kind: string;
  namespace: string;
  name: string;
  /** Its cluster when that isn't the current one (a row of a list that shows several). */
  cluster?: string;
}

export interface ResourceList {
  cpu?: string;
  memory?: string;
}

export interface ContainerSpec {
  name: string;
  image?: string;
  resources?: { requests?: ResourceList; limits?: ResourceList };
  /** Always on an init container makes it a native sidecar. */
  restartPolicy?: string;
}

/** What a container of a pod template is: an app container, a native sidecar or an init container. */
export type ContainerRole = "main" | "sidecar" | "init";

export interface TemplateContainer extends ContainerSpec {
  role: ContainerRole;
}

export type Workload = Record<string, unknown> & {
  metadata?: { name?: string; namespace?: string; uid?: string; resourceVersion?: string; labels?: Record<string, string>; annotations?: Record<string, string> };
};

function podSpec(obj: Workload, kind: string): { containers?: ContainerSpec[]; initContainers?: ContainerSpec[] } | undefined {
  const spec = obj.spec as Record<string, unknown> | undefined;
  if (kind === "Pod") return spec;
  const template = kind === "CronJob"
    ? ((spec?.jobTemplate as Record<string, unknown> | undefined)?.spec as Record<string, unknown> | undefined)?.template
    : spec?.template;
  return (template as Record<string, unknown> | undefined)?.spec as { containers?: ContainerSpec[]; initContainers?: ContainerSpec[] } | undefined;
}

/**
 * The containers of a workload's pod template, or of a pod, each with its
 * role: the app containers first, then native sidecars, then init
 * containers. A pod's debug containers aren't among them.
 */
export function templateContainers(obj: Workload | undefined, kind: string): TemplateContainer[] {
  const spec = obj ? podSpec(obj, kind) : undefined;
  const init = spec?.initContainers ?? [];
  return [
    ...(spec?.containers ?? []).map((c) => ({ ...c, role: "main" as const })),
    ...init.filter((c) => c.restartPolicy === "Always").map((c) => ({ ...c, role: "sidecar" as const })),
    ...init.filter((c) => c.restartPolicy !== "Always").map((c) => ({ ...c, role: "init" as const })),
  ];
}

/**
 * The containers of a workload's template, or of a pod, that an edit
 * reaches: a pod past its init containers has them out, since they don't
 * run again (while it is still in them, as with Init:ImagePullBackOff, a
 * new image takes effect).
 */
export function editableContainers(obj: Workload | undefined, kind: string): TemplateContainer[] {
  const all = templateContainers(obj, kind);
  if (kind !== "Pod") return all;
  const initialized = ((obj?.status as { conditions?: { type?: string; status?: string }[] } | undefined)?.conditions ?? [])
    .some((c) => c.type === "Initialized" && c.status === "True");
  return initialized ? all.filter((c) => c.role !== "init") : all;
}

/**
 * A copy of obj with container changed by edit: an app, init or sidecar
 * container, by its name (unique across them in a pod). Throws when the
 * template has no container of that name.
 */
export function withContainer(obj: Workload, kind: string, container: string, edit: (c: ContainerSpec) => void): Workload {
  const copy = structuredClone(obj);
  const spec = podSpec(copy, kind);
  const c = [...(spec?.containers ?? []), ...(spec?.initContainers ?? [])].find((x) => x.name === container);
  if (!c) throw new Error(`no container ${container}`);
  edit(c);
  return copy;
}

/** Sets or, with an empty value, removes one request or limit. */
export function setResource(c: ContainerSpec, kind: "requests" | "limits", name: "cpu" | "memory", value: string): void {
  const resources = (c.resources ??= {});
  const list = (resources[kind] ??= {});
  if (value.trim()) list[name] = value.trim();
  else delete list[name];
  if (Object.keys(list).length === 0) delete resources[kind];
}

const MI = 2 ** 20;

/**
 * Memory to try after an OOM kill: half as much again as now, rounded up
 * to a whole 64Mi (256Mi from 1Gi up), and at least 128Mi.
 */
export function suggestMemory(current: string | undefined): string {
  const bytes = quantityValue(current) ?? 0;
  const want = Math.max(bytes * 1.5, 128 * MI);
  const step = want >= 1024 * MI ? 256 * MI : 64 * MI;
  const mi = Math.ceil(want / step) * step / MI;
  return mi % 1024 === 0 ? `${mi / 1024}Gi` : `${mi}Mi`;
}

/** The API path of a workload, or of a pod. */
function workloadPath(ref: WorkloadRef): string | undefined {
  const k = editable(ref.kind);
  return k ? `/api/v1/namespaces/${P(ref.namespace)}/${k.resource}/${P(ref.name)}` : undefined;
}

/** The query naming the kind's group, outside the core group. */
const groupQuery = (kind: string) => {
  const q = new URLSearchParams();
  const group = editable(kind)?.group;
  if (group) q.set("group", group);
  return q;
};

/** What a change to ref's containers asks to be allowed: a patch of it (patchWorkload). */
export function workloadPatchCheck(ref: WorkloadRef): { verb: "patch"; resource: string; group: string; namespace: string } {
  const k = editable(ref.kind);
  return { verb: "patch", resource: k?.resource ?? "", group: k?.group ?? "", namespace: ref.namespace };
}

export async function getWorkload(ref: WorkloadRef): Promise<Workload> {
  const path = workloadPath(ref);
  if (!path) throw new Error(`${ref.kind} has no pod template KubeGlass can edit`);
  const q = groupQuery(ref.kind).toString();
  const res = await apiClient.get<APIEnvelope<Workload>>(q ? `${path}?${q}` : path, { cluster: ref.cluster });
  if (!res?.data) throw new Error("empty response");
  return res.data;
}

/**
 * Sends what changed from read (the object as getWorkload read it) to
 * edited, as a dry run when dryRun is set. The change is the user's to
 * make, as with kubectl set image, so it is saved even if the same
 * fields changed since. Returns the object as saved.
 */
export async function patchWorkload(ref: WorkloadRef, read: Workload, edited: Workload, dryRun: boolean): Promise<Workload | undefined> {
  const path = workloadPath(ref);
  if (!path) throw new Error(`${ref.kind} has no pod template KubeGlass can edit`);
  const q = groupQuery(ref.kind);
  if (dryRun) q.set("dryRun", "true");
  const query = q.toString();
  // JSON is YAML too.
  return (await sendEdit(query ? `${path}/yaml?${query}` : `${path}/yaml`, { yaml: JSON.stringify(edited), base: JSON.stringify(read), overwrite: true }, ref.cluster)) as Workload | undefined;
}
