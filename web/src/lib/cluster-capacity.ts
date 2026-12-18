// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What the cluster's pods ask for against what its nodes offer, as
 * `kubectl describe node` adds up "Allocated resources": the requests of
 * every pod placed on a node that isn't finished, over the nodes'
 * allocatable CPU and memory. A pod no node has room for asks for nothing
 * yet: counting it could put requests far past what the nodes have.
 * A pod's requests are its effective requests, as the scheduler and kubectl
 * count them (podRequests).
 */
import { quantityValue } from "@/lib/quantity";
import type { KubeNode } from "@/types/cluster";
import type { Pod } from "@/types/workloads";

export interface Allocation {
  /** Requested by the pods on the nodes that aren't finished. */
  requested: number;
  /** Allocatable on every node. */
  allocatable: number;
}

export interface ClusterAllocation {
  cpu: Allocation;
  memory: Allocation;
}

/** CPU in cores and memory in bytes; undefined until there is a node to compare with. */
export function clusterAllocation(pods: readonly Pod[], nodes: readonly KubeNode[]): ClusterAllocation | undefined {
  const out: ClusterAllocation = { cpu: { requested: 0, allocatable: 0 }, memory: { requested: 0, allocatable: 0 } };
  for (const n of nodes) {
    out.cpu.allocatable += quantityValue(n.status?.allocatable?.cpu) ?? 0;
    out.memory.allocatable += quantityValue(n.status?.allocatable?.memory) ?? 0;
  }
  if (out.cpu.allocatable <= 0 && out.memory.allocatable <= 0) return undefined;
  for (const p of pods) {
    const phase = p.status?.phase;
    if (phase === "Succeeded" || phase === "Failed" || !p.spec?.nodeName) continue;
    const r = podRequests(p);
    out.cpu.requested += r.cpu;
    out.memory.requested += r.memory;
  }
  return out;
}

/**
 * A pod's effective CPU (cores) and memory (bytes) requests, by the rules of
 * k8s.io/component-helpers resource.PodRequests that kubectl and the
 * scheduler use: the app containers' sum plus the sidecars' (init containers
 * with restartPolicy Always, which keep running), or the largest one-off init
 * container with the sidecars started before it, whichever is more; pod-level
 * requests in place of that sum when the pod sets them; then the pod's
 * overhead on top.
 */
export function podRequests(pod: Pick<Pod, "spec">): { cpu: number; memory: number } {
  const cpu = (q?: { cpu?: string }) => quantityValue(q?.cpu) ?? 0;
  const memory = (q?: { memory?: string }) => quantityValue(q?.memory) ?? 0;
  const spec = pod.spec;
  const reqs = { cpu: 0, memory: 0 };
  for (const c of spec?.containers ?? []) {
    reqs.cpu += cpu(c.resources?.requests);
    reqs.memory += memory(c.resources?.requests);
  }
  const sidecars = { cpu: 0, memory: 0 };
  const init = { cpu: 0, memory: 0 };
  for (const c of spec?.initContainers ?? []) {
    const own = { cpu: cpu(c.resources?.requests), memory: memory(c.resources?.requests) };
    let at: { cpu: number; memory: number };
    if (c.restartPolicy === "Always") {
      reqs.cpu += own.cpu;
      reqs.memory += own.memory;
      sidecars.cpu += own.cpu;
      sidecars.memory += own.memory;
      at = { ...sidecars };
    } else {
      at = { cpu: own.cpu + sidecars.cpu, memory: own.memory + sidecars.memory };
    }
    init.cpu = Math.max(init.cpu, at.cpu);
    init.memory = Math.max(init.memory, at.memory);
  }
  reqs.cpu = Math.max(reqs.cpu, init.cpu);
  reqs.memory = Math.max(reqs.memory, init.memory);
  const podLevel = spec?.resources?.requests;
  if (podLevel?.cpu !== undefined) reqs.cpu = cpu(podLevel);
  if (podLevel?.memory !== undefined) reqs.memory = memory(podLevel);
  reqs.cpu += cpu(spec?.overhead);
  reqs.memory += memory(spec?.overhead);
  return reqs;
}

/** A share of allocatable as a percentage, or undefined when there is nothing to compare with. */
export function percentOf(part: number, a: Allocation): number | undefined {
  return a.allocatable > 0 ? (part / a.allocatable) * 100 : undefined;
}
