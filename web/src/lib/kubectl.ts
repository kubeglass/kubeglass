// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Kubectl command generators for any Kubernetes resource.
 *
 * Every function returns a ready-to-copy `kubectl` command string.
 * Shell-special characters are safely escaped via {@link shellEscape}.
 */

/**
 * Escape a string for safe use in a shell single-quoted context.
 *
 * Wraps `s` in single quotes and escapes any embedded single quotes
 * using the `'\''` idiom.
 *
 * @param s - The raw string to escape.
 * @returns A safely-quoted shell string.
 */
export function shellEscape(s: string): string {
  // Strip null bytes and control characters (U+0000-U+001F)
  // eslint-disable-next-line no-control-regex -- Intentional: stripping terminal control sequences for security
  const clean = s.replace(/[\x00-\x1f]/g, '');
  // Wrap in single quotes and escape any embedded single quotes: ' -> '\''
  return `'${  clean.replace(/'/g, "'\\''")  }'`;
}

/**
 * command, run on the kubeconfig context `context`: kubectl and oc get
 * --context after their name, so it holds for every command (exec and
 * port-forward too, whose words after -- go to the container), and velero
 * gets --kubecontext. KubeGlass's cluster isn't the kubeconfig's current
 * context (switching clusters here leaves the kubeconfig alone), so a
 * command without it would act on whatever cluster kubectl is on.
 * Without a context, or for another program, the command is left alone.
 */
export function onContext(command: string, context?: string): string {
  if (!context) return command;
  const flag = shellEscape(context);
  const program = /^(kubectl|oc) /.exec(command);
  if (program) return `${program[1]} --context ${flag} ${command.slice(program[0].length)}`;
  if (command.startsWith("velero ")) return `${command} --kubecontext ${flag}`;
  return command;
}

/**
 * The namespace flag of a command about one object: -n and its namespace,
 * whatever its name (a namespace can be called "all"), or nothing for a
 * cluster-scoped object. A name never goes with --all-namespaces, which
 * kubectl refuses.
 */
function nsFlag(namespace?: string): string {
  return namespace ? ` -n ${shellEscape(namespace)}` : "";
}

/** Map from lowercased kind -> canonical kubectl resource name. */
const RESOURCE_NAMES: Readonly<Record<string, string>> = {
  pod: "pod",
  deployment: "deployment",
  service: "service",
  statefulset: "statefulset",
  daemonset: "daemonset",
  job: "job",
  cronjob: "cronjob",
  configmap: "configmap",
  secret: "secret",
  ingress: "ingress",
  namespace: "namespace",
  node: "node",
  persistentvolumeclaim: "pvc",
  persistentvolume: "pv",
  storageclass: "storageclass",
  serviceaccount: "serviceaccount",
  clusterrole: "clusterrole",
  clusterrolebinding: "clusterrolebinding",
  role: "role",
  rolebinding: "rolebinding",
  networkpolicy: "networkpolicy",
  horizontalpodautoscaler: "hpa",
  replicaset: "replicaset",
  endpoints: "endpoints",
};

/** Cluster-scoped resource kinds that never accept a `-n` flag. */
const clusterScoped = new Set(["node", "namespace", "persistentvolume", "storageclass", "clusterrole", "clusterrolebinding"]);

/** What a command calls a kind: kubectl's word for it, and whether its objects have a namespace. */
export interface KubectlResource {
  /** pod, pvc, or a custom resource's resource.group (certificates.cert-manager.io). */
  word: string;
  namespaced: boolean;
}

/** The kind as the registry knows it, when the page has it. */
export interface KubectlKind {
  id: string;
  kind: string;
  builtin: boolean;
  namespaced: boolean;
}

/**
 * The kubectl resource of a page's object. A kind the registry knows gives
 * its scope, and a custom one its id, which is kubectl's resource.group
 * (certificates.cert-manager.io); a built-in kind keeps kubectl's short
 * word. Without the registry's kind, the kind's name decides.
 */
export function kubectlResource(kind: string, def?: KubectlKind): KubectlResource {
  if (def) {
    const k = def.kind.toLowerCase();
    return { word: def.builtin ? (RESOURCE_NAMES[k] ?? def.id) : def.id, namespaced: def.namespaced };
  }
  const k = (kind ?? "").toLowerCase();
  return { word: RESOURCE_NAMES[k] ?? k, namespaced: !clusterScoped.has(k) };
}

/** The resource, the quoted name and the namespace flag, as kubectl reads them after its verb. */
function target(res: KubectlResource, name: string, namespace?: string): string {
  return `${res.word} ${shellEscape(name)}${res.namespaced ? nsFlag(namespace) : ""}`;
}

/** Generate a `kubectl get <resource> <name>` command. */
export function kubectlGet(res: KubectlResource, name: string, namespace?: string): string {
  return `kubectl get ${target(res, name, namespace)}`;
}

/** Generate a `kubectl describe` command. */
export function kubectlDescribe(res: KubectlResource, name: string, namespace?: string): string {
  return `kubectl describe ${target(res, name, namespace)}`;
}

/** Generate a `kubectl delete` command. */
export function kubectlDelete(res: KubectlResource, name: string, namespace?: string): string {
  return `kubectl delete ${target(res, name, namespace)}`;
}

/**
 * Generate a `kubectl logs` command.
 *
 * @param name - Pod name.
 * @param namespace - Pod namespace.
 * @param container - Optional container name (for multi-container pods).
 * @param follow - If `true`, append `-f` for streaming logs.
 * @param previous - If `true`, the logs of the container's previous run.
 */
export function kubectlLogs(name: string, namespace?: string, container?: string, follow?: boolean, previous?: boolean): string {
  let cmd = `kubectl logs ${shellEscape(name)}${nsFlag(namespace)}`;
  if (container) cmd += ` -c ${shellEscape(container)}`;
  if (follow) cmd += " -f";
  if (previous) cmd += " --previous";
  return cmd;
}

/**
 * Generate a `kubectl exec -it` command to open an interactive shell.
 *
 * @param name - Pod name.
 * @param namespace - Pod namespace.
 * @param container - Optional container name.
 */
export function kubectlExec(name: string, namespace?: string, container?: string): string {
  let cmd = `kubectl exec -it ${shellEscape(name)}${nsFlag(namespace)}`;
  if (container) cmd += ` -c ${shellEscape(container)}`;
  cmd += " -- /bin/sh";
  return cmd;
}

/** Generate a `kubectl scale` command. */
export function kubectlScale(res: KubectlResource, name: string, replicas: number, namespace?: string): string {
  return `kubectl scale ${res.word} ${shellEscape(name)} --replicas=${replicas}${res.namespaced ? nsFlag(namespace) : ""}`;
}

/** Generate a `kubectl edit` command. */
export function kubectlEdit(res: KubectlResource, name: string, namespace?: string): string {
  return `kubectl edit ${target(res, name, namespace)}`;
}

/** Generate a `kubectl label` or `kubectl annotate` command with a key=value to fill in. */
export function kubectlLabel(verb: "label" | "annotate", res: KubectlResource, name: string, namespace?: string): string {
  return `kubectl ${verb} ${target(res, name, namespace)} key=value`;
}

/** Generate a `kubectl rollout status`, `history`, `undo` or `restart` command. */
export function kubectlRollout(action: "status" | "history" | "undo" | "restart" | "resume", res: KubectlResource, name: string, namespace?: string): string {
  return `kubectl rollout ${action} ${target(res, name, namespace)}`;
}

/**
 * Generate a `kubectl port-forward` command. A Service's goes to svc/<name>:
 * kubectl takes a bare name for a pod's.
 *
 * @param name - Pod or Service name.
 * @param namespace - Its namespace.
 * @param localPort - Local port to bind.
 * @param remotePort - Remote port to forward to.
 * @param service - The name is a Service's.
 */
export function kubectlPortForward(name: string, namespace: string | undefined, localPort: number, remotePort: number, service = false): string {
  return `kubectl port-forward ${shellEscape(service ? `svc/${name}` : name)} ${localPort}:${remotePort}${nsFlag(namespace)}`;
}

/** Generate a `kubectl get … -o yaml` command. */
export function kubectlGetYaml(res: KubectlResource, name: string, namespace?: string): string {
  return `kubectl get ${target(res, name, namespace)} -o yaml`;
}

/**
 * Generate a `kubectl top` command.
 *
 * @param type - `"pod"` or `"node"`.
 * @param name - Optional resource name to scope the output.
 * @param namespace - Optional namespace (only used for pods).
 */
export function kubectlTop(type: "pod" | "node", name?: string, namespace?: string): string {
  let cmd = `kubectl top ${type}`;
  if (name) cmd += ` ${shellEscape(name)}`;
  if (type === "pod" && namespace) cmd += nsFlag(namespace);
  return cmd;
}

