// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The dock's tabs: which ones run a shell, and the objects the others
 * (a workload's logs, an object's YAML) are about. The tabs themselves are
 * sessions in the terminal store.
 */
import { P } from "@/lib/api";
import type { DockObject, TerminalSession, TerminalType } from "@/types/terminal";

/** Tabs that run a shell, as opposed to logs or YAML; a session without a type is a pod's shell. */
export function isShellType(type: TerminalType | undefined): boolean {
  return type === undefined || type === "pod-exec" || type === "node-shell" || type === "local-shell";
}

/** Whether the tab runs a shell (takes input, can be searched, cleared and broadcast to). */
export function isShellSession(session: Pick<TerminalSession, "type">): boolean {
  return isShellType(session.type);
}

/**
 * The cluster a tab's requests name: its own, when the app shows another
 * (the X-KubeGlass-Cluster header; cluster= on a socket), so a tab reads and
 * changes its own cluster's object whatever the app shows. Undefined on the
 * app's cluster, and for a tab opened before the app knew its cluster
 * (an empty clusterContext). A context named "default", as k3s names its
 * own, is a cluster like any other.
 */
export function tabCluster(session: { clusterContext?: string }, current: string): string | undefined {
  const cluster = session.clusterContext;
  return cluster && cluster !== current ? cluster : undefined;
}

/** Whether the tab shows logs. */
export function isLogsSession(session: Pick<TerminalSession, "type">): boolean {
  return session.type === "pod-logs" || session.type === "workload-logs";
}

/** The object a kind's row or page is about, for a dock tab. */
export function dockObject(kind: { kind: string; resource: string; group: string; namespaced: boolean }, namespace: string | undefined, name: string): DockObject {
  return { kind: kind.kind, plural: kind.resource, group: kind.group, namespace: kind.namespaced ? namespace : undefined, name };
}

/** What a tab for the object is called: "Deployment web". */
export function dockObjectLabel(object: DockObject): string {
  return `${object.kind} ${object.name}`;
}

/** Whether a and b are the same object. */
export function sameObject(a: DockObject | undefined, b: DockObject | undefined): boolean {
  return !!a && !!b && a.group === b.group && a.plural === b.plural && (a.namespace ?? "") === (b.namespace ?? "") && a.name === b.name;
}

/**
 * The object's address in the API (the generic endpoints, which serve any
 * type), with more of the path after it ("/yaml") and its group.
 */
export function dockObjectPath(object: DockObject, suffix = "", query?: Record<string, string>): string {
  const base = object.namespace
    ? `/api/v1/namespaces/${P(object.namespace)}/${P(object.plural)}/${P(object.name)}`
    : `/api/v1/cluster/${P(object.plural)}/${P(object.name)}`;
  const params = new URLSearchParams(query);
  if (object.group) params.set("group", object.group);
  const q = params.toString();
  return `${base}${suffix}${q ? `?${q}` : ""}`;
}

/** The parts of a pod that say which container a shell opens in. */
export interface ShellPod {
  metadata?: { annotations?: Record<string, string> };
  spec?: { containers?: { name: string }[] };
  status?: { containerStatuses?: { name: string; ready?: boolean; state?: { running?: unknown } }[] };
}

/** The annotation that names the container kubectl exec and logs use. */
export const DEFAULT_CONTAINER_ANNOTATION = "kubectl.kubernetes.io/default-container";

/**
 * The container a shell opens in without asking: the one the
 * default-container annotation names, or the only one. Undefined when the
 * pod has several and names none: then the user picks.
 */
export function shellContainer(pod: ShellPod | undefined): string | undefined {
  const containers = pod?.spec?.containers ?? [];
  const named = pod?.metadata?.annotations?.[DEFAULT_CONTAINER_ANNOTATION];
  if (named && containers.some((c) => c.name === named)) return named;
  return containers.length === 1 ? containers[0]!.name : undefined;
}

/** A pod's containers, for choosing one: its name, whether the annotation names it, whether it runs. */
export function shellContainers(pod: ShellPod | undefined): { name: string; isDefault: boolean; running: boolean }[] {
  const named = pod?.metadata?.annotations?.[DEFAULT_CONTAINER_ANNOTATION];
  const statuses = new Map((pod?.status?.containerStatuses ?? []).map((s) => [s.name, s]));
  return (pod?.spec?.containers ?? []).map((c) => ({ name: c.name, isDefault: c.name === named, running: !!statuses.get(c.name)?.state?.running }));
}
