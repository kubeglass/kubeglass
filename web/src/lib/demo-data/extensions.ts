// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The demo's extensions file: GET /api/v1/extensions and the editor's
 * endpoints. Saving keeps the text until the page reloads. The demo reads
 * YAML in the browser, so it finds syntax mistakes but not the server's
 * other checks.
 */
import { load, YAMLException } from "js-yaml";

import type { ExtensionHotkey, Extensions, ExtensionsFile } from "@/lib/extensions";

const PATH = "~/.kubeglass/extensions.yaml";

const INITIAL = `# Links and commands for the shop's services.
actions:
  - name: Grafana dashboard
    kinds: [Deployment, StatefulSet, Pod]
    url: https://grafana.example.com/d/workload?var-namespace={namespace}&var-workload={name}
  - name: Tail logs with stern
    kinds: [Deployment, StatefulSet]
    command: stern -n {namespace} {name} --context {context}
    key: Shift-T
  - name: Loki logs
    kinds: [Pod]
    url: https://grafana.example.com/d/loki-logs/logs?var-namespace={namespace}&var-pod={name}
    when:
      namespaces: [production, staging]

columns:
  - kind: Deployment
    name: Argo CD app
    path: '.metadata.labels["argocd.argoproj.io/instance"]'

aliases:
  dp: deployments

hotkeys:
  Shift-1: ":deploy"
  Shift-2:
    command: ":po production"
    description: Pods in production

links:
  - label: Argo CD
    url: https://argocd.example.com/applications?cluster={context}
    icon: git
  - label: Grafana
    url: https://grafana.example.com/d/cluster?var-cluster={context}&var-namespace={namespace}
    icon: dashboard
  - label: Runbooks
    url: https://wiki.example.com/runbooks
    icon: book
    when:
      contexts: ["shopkube-prod-*"]

panels:
  - name: CPU and memory
    kinds: [Deployment]
    iframe: https://grafana.example.com/d-solo/workload/workload?var-namespace={namespace}&var-workload={name}&panelId=2
    height: 280
  - name: Ownership
    kinds: [Deployment, StatefulSet]
    fields:
      - name: App
        path: .metadata.labels.app
      - name: Argo CD app
        path: '.metadata.labels["argocd.argoproj.io/instance"]'
      - name: Helm chart
        path: '.metadata.labels["helm.sh/chart"]'
      - name: Replicas
        path: .spec.replicas

allowedOrigins:
  - https://grafana.example.com
`;

let text = INITIAL;

/** A version's name; the demo only needs it to change with the text. */
function hash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return `demo-${(h >>> 0).toString(16)}`;
}

/** The text as the server would serve it, without its checks beyond YAML. */
function parse(content: string): { file: ExtensionsFile; problems: { text: string; line?: number }[] } {
  let raw: unknown;
  try {
    raw = load(content) ?? {};
  } catch (e) {
    if (e instanceof YAMLException) return { file: {}, problems: [{ text: e.reason, line: e.mark ? e.mark.line + 1 : undefined }] };
    return { file: {}, problems: [{ text: String(e) }] };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) return { file: {}, problems: [{ text: "the file must be a mapping of sections", line: 1 }] };
  const file = raw as ExtensionsFile & { hotkeys?: Record<string, ExtensionHotkey | string> };
  const hotkeys: Record<string, ExtensionHotkey> = {};
  for (const [k, v] of Object.entries(file.hotkeys ?? {})) hotkeys[k] = typeof v === "string" ? { command: v.startsWith(":") ? v : `:${v}` } : v;
  const asList = (v: unknown) => (typeof v === "string" ? [v] : (v as string[] | undefined) ?? []);
  return {
    file: {
      ...file,
      hotkeys,
      actions: file.actions?.map((a) => ({ ...a, kinds: asList(a.kinds) })),
      panels: file.panels?.map((p) => ({ ...p, kinds: asList(p.kinds) })),
    },
    problems: [],
  };
}

function loaded(): Extensions {
  const { file, problems } = parse(text);
  return { path: PATH, found: true, problems, ...file };
}

/** What importing the k9s examples gives, as the server works it out. */
const K9S_PREVIEW = {
  dir: "~/.config/k9s",
  looked: ["~/.config/k9s", "~/Library/Application Support/k9s"],
  files: [
    { name: "plugins.yaml", path: "~/.config/k9s/plugins.yaml", found: true },
    { name: "hotkeys.yaml", path: "~/.config/k9s/hotkeys.yaml", found: true },
    { name: "aliases.yaml", path: "~/.config/k9s/aliases.yaml", found: true },
  ],
  entries: [
    { source: "plugins.yaml", name: "fred", status: "maps", result: "actions:\n  - name: Pod logs\n    kinds: [pods]\n    command: kubectl logs -f {name} -n {namespace} --context {context}\n    key: Ctrl-L\n" },
    { source: "plugins.yaml", name: "jqlogs", status: "maps", result: "actions:\n  - name: Logs (jq)\n    kinds: [pods]\n    command: kubectl jq {name} {namespace} {context}\n    key: Ctrl-J\n" },
    { source: "plugins.yaml", name: "loki-container", status: "changed", notes: ["runs on pods; {container} is the container you pick when it runs"], result: "actions:\n  - name: loki fmt\n    kinds: [pods]\n    command: logcli query '{ namespace = \"{namespace}\", pod = \"{name}\", container = \"{container}\" }' -f\n    key: Shift-L\n" },
    { source: "plugins.yaml", name: "stern", status: "skipped", notes: ["KubeGlass has no placeholder for $FILTER"] },
    { source: "plugins.yaml", name: "helm-values", status: "skipped", notes: ["helm isn't a kind; KubeGlass puts actions on objects"] },
    { source: "hotkeys.yaml", name: "shift-0", status: "maps", result: "hotkeys:\n  Shift-0:\n    command: \":pods\"\n    description: Viewing pods\n" },
    { source: "hotkeys.yaml", name: "shift-1", status: "exists", notes: ["the extensions file has a hotkey Shift-1 already"] },
    { source: "hotkeys.yaml", name: "shift-2", status: "exists", notes: ["the extensions file has a hotkey Shift-2 already"] },
    { source: "hotkeys.yaml", name: "shift-s", status: "skipped", notes: ["its command uses variables, and KubeGlass's hotkeys run a fixed command"] },
    { source: "aliases.yaml", name: "crb", status: "maps", result: "aliases:\n  crb: clusterrolebindings.rbac.authorization.k8s.io\n" },
    { source: "aliases.yaml", name: "fred", status: "skipped", notes: ["it opens a view with a namespace or labels too; KubeGlass's aliases name a kind"] },
  ],
};

function withK9s(content: string): string {
  return content
    .replace(/^aliases:\n/m, "aliases:\n  crb: clusterrolebindings.rbac.authorization.k8s.io\n")
    .replace(/^hotkeys:\n/m, "hotkeys:\n  Shift-0:\n    command: \":pods\"\n    description: Viewing pods\n")
    .replace(/^actions:\n/m, "actions:\n  - name: Pod logs\n    kinds: [pods]\n    command: kubectl logs -f {name} -n {namespace} --context {context}\n    key: Ctrl-L\n  - name: Logs (jq)\n    kinds: [pods]\n    command: kubectl jq {name} {namespace} {context}\n    key: Ctrl-J\n  - name: loki fmt\n    kinds: [pods]\n    command: logcli query '{ namespace = \"{namespace}\", pod = \"{name}\", container = \"{container}\" }' -f\n    key: Shift-L\n");
}

/**
 * The demo's answer for an extensions endpoint, or undefined for other
 * paths. changed is true after a save, so cached answers are dropped.
 */
export function demoExtensions(path: string, method: string, body: unknown): { data: unknown; changed?: boolean } | undefined {
  if (path === "/api/v1/extensions" && method === "GET") return { data: loaded() };
  if (path === "/api/v1/extensions/file") {
    if (method === "GET") {
      return { data: { path: PATH, found: true, content: text, hash: hash(text), canSave: true, canImport: true, inCluster: false } };
    }
    if (method === "PUT") {
      const content = (body as { content?: string } | undefined)?.content ?? "";
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
      const backup = text ? `${PATH}.${stamp}.bak` : undefined;
      text = content;
      return { data: { loaded: loaded(), hash: hash(text), backup }, changed: true };
    }
  }
  if (path === "/api/v1/extensions/validate" && method === "POST") {
    return { data: parse((body as { content?: string } | undefined)?.content ?? "") };
  }
  if (path === "/api/v1/extensions/k9s" && method === "GET") {
    return { data: { ...K9S_PREVIEW, content: withK9s(text), baseHash: hash(text) } };
  }
  return undefined;
}
