// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a list filter (and the demo's search) finds an object by besides
 * its columns: its IP addresses and hostnames, the node a pod runs on, and
 * the images it runs. These are what people paste from a log line or an
 * error ("dial tcp 10.42.0.17:8080", "pull grafana/grafana:12.4.0"), and
 * mostly not in a list's visible columns. The server's search reads the
 * same fields (internal/api/search.go addressesOf, placementOf, imagesOf).
 */

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** The value at path: a field, or (for a list of objects) that field of each. */
function at(obj: unknown, path: readonly string[]): string[] {
  let values: unknown[] = [obj];
  for (const key of path) {
    values = values.flatMap((v) => {
      if (Array.isArray(v)) return v.map((e) => (isObj(e) ? e[key] : undefined));
      return isObj(v) ? [v[key]] : [];
    });
  }
  return values.flatMap((v): unknown[] => (Array.isArray(v) ? (v as unknown[]) : [v])).filter((v): v is string => typeof v === "string" && v !== "" && v !== "None");
}

/** Where each kind keeps its addresses, its placement and its containers' images. */
const PATHS: Record<string, readonly (readonly string[])[]> = {
  Pod: [["status", "podIP"], ["status", "podIPs", "ip"], ["status", "hostIP"], ["spec", "nodeName"], ["spec", "containers", "image"], ["spec", "initContainers", "image"]],
  Service: [["spec", "clusterIP"], ["spec", "clusterIPs"], ["spec", "externalIPs"], ["spec", "loadBalancerIP"], ["spec", "externalName"], ["status", "loadBalancer", "ingress", "ip"], ["status", "loadBalancer", "ingress", "hostname"]],
  Node: [["status", "addresses", "address"]],
  Ingress: [["spec", "rules", "host"], ["status", "loadBalancer", "ingress", "ip"], ["status", "loadBalancer", "ingress", "hostname"]],
  EndpointSlice: [["endpoints", "addresses"]],
};

const TEMPLATE_IMAGES = [["spec", "template", "spec", "containers", "image"], ["spec", "template", "spec", "initContainers", "image"]] as const;
const WORKLOADS = new Set(["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job"]);

/** The addresses, node and images obj is found by; kind is its kind when the object doesn't say. */
export function objectSearchTerms(obj: unknown, kind = isObj(obj) && typeof obj.kind === "string" ? obj.kind : ""): string[] {
  const paths: readonly (readonly string[])[] =
    PATHS[kind] ??
    (WORKLOADS.has(kind) ? TEMPLATE_IMAGES : kind === "CronJob" ? [["spec", "jobTemplate", "spec", "template", "spec", "containers", "image"]] : []);
  return [...new Set(paths.flatMap((p) => at(obj, p)))];
}

/** Labels as the list filter takes them: key=value pairs joined by commas. */
const LABEL_LIST = /^[^=,\s]+=[^=,\s]*(?:,[^=,\s]+=[^=,\s]*)+$/;

/**
 * The query as the server's search reads it, words that must all match:
 * labels written as the list filter takes them (app=web,tier=front)
 * become a word each, as kubectl's -l would require them all.
 */
export function searchWords(query: string): string {
  return query.trim().split(/\s+/).flatMap((w) => (LABEL_LIST.test(w) ? w.split(",") : [w])).join(" ");
}
