// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Kubernetes contexts and connect methods.
 */
import { ApiError } from "@/lib/api";

import { envelope } from "./helpers";

/** The demo cluster whose sample objects carry every problem; the others share them, quieter. */
export const DEMO_PRIMARY = "shopkube-prod-us-east-1";

/**
 * Demo clusters that don't answer, with the server's reason: a kind cluster
 * that is down, and an AKS one whose sign-in hasn't happened. Switching to
 * one shows what a real unreachable cluster shows.
 */
export const DEMO_UNREACHABLE: Readonly<Record<string, string>> = {
  "shopkube-dev-local": "the cluster didn't answer",
  "corp-aks-westeurope": "not signed in yet",
};

/** Requests a server answers without the cluster: its own state, the kubeconfig's contexts, settings. */
const NEEDS_NO_CLUSTER = /^\/(healthz|readyz)$|^\/api\/v1\/(contexts(\/|$)|demo-config|settings|preferences|extensions|fleet\/|connect\/|auth|whoami|version)/;

/** True when the current demo cluster can't answer this request. */
export function demoClusterDown(path: string): string | undefined {
  const reason = DEMO_UNREACHABLE[demoCurrentContext];
  return reason && !NEEDS_NO_CLUSTER.test(path) ? reason : undefined;
}

/** The demo server's current context; switching moves it, as on a real server. */
let demoCurrentContext = DEMO_PRIMARY;

export function switchDemoContext(name: string): void {
  demoCurrentContext = name;
}

export function demoContext(): string {
  return demoCurrentContext;
}

/** fn's answer as if ctx were the current demo cluster, for tables that describe every cluster. */
export function asDemoContext<T>(ctx: string, fn: () => T): T {
  const was = demoCurrentContext;
  demoCurrentContext = ctx;
  try {
    return fn();
  } finally {
    demoCurrentContext = was;
  }
}

/**
 * The contexts Clusters › Remove from kubeconfig took out. The kubeconfig
 * is the user's own, as KubeGlass's settings are: the demo keeps the change
 * in memory, and every list of clusters leaves them out until the page
 * reloads.
 */
const removedContexts = new Set<string>();

/** Whether the demo's kubeconfig still has the context. */
export function demoHasContext(name: string): boolean {
  return !removedContexts.has(name);
}

/** Context list items as handleListContexts in internal/api/context.go returns them. */
function demoContexts() {
  return allDemoContexts().filter((c) => demoHasContext(c.name)).map((c) => ({ ...c, isCurrent: c.name === demoCurrentContext }));
}

/** DELETE /api/v1/connect/clusters/{name}, as handleDisconnect answers it. */
export function demoRemoveContext(name: string) {
  if (name === demoCurrentContext) {
    throw new ApiError(409, "Conflict", { error: "active_context", message: "Cannot disconnect the currently active context. Switch to another context first." });
  }
  if (!demoContexts().some((c) => c.name === name)) {
    throw new ApiError(404, "Not Found", { error: "context_not_found", message: `Context "${name}" not found` });
  }
  removedContexts.add(name);
  return envelope({ message: `Disconnected from ${name}` });
}

function allDemoContexts() {
  return [
    // No namespace of its own: the sample data opens on every namespace, as
    // a context opens in its kubeconfig namespace (stores/appStore).
    { name: DEMO_PRIMARY, cluster: "arn:aws:eks:us-east-1:123456789012:cluster/shopkube-prod", isCurrent: true, authInfoType: "exec" },
    { name: "shopkube-staging-us-east-1", cluster: "arn:aws:eks:us-east-1:123456789012:cluster/shopkube-staging", namespace: "staging", isCurrent: false, authInfoType: "exec" },
    { name: "shopkube-prod-eu-west-1", cluster: "arn:aws:eks:eu-west-1:123456789012:cluster/shopkube-eu", namespace: "production", isCurrent: false, authInfoType: "exec" },
    { name: "shopkube-dev-local", cluster: "kind-shopkube-dev", isCurrent: false, authInfoType: "certificate" },
    // Signs in with kubelogin, so the server leaves it alone until someone opens it.
    { name: "corp-aks-westeurope", cluster: "corp-aks-westeurope", isCurrent: false, authInfoType: "azure-exec" },
  ];
}

const CHECKBOX = "checkbox" as const;

/**
 * The fixed method list from buildAvailableMethods in
 * internal/api/connect_handlers.go. The contexts point at EKS, so the server
 * marks the kubeconfig method as recommended and adds the EKS help text.
 */
function demoConnectMethods() {
  return [
    {
      id: "token", name: "Bearer Token", icon: "key", provider: "all",
      description: "Connect using a bearer token from your cluster. Works with all distributions - fastest way to connect.",
      fields: [
        { name: "server", label: "API Server URL", type: "url" as const, placeholder: "https://api.cluster.example.com:6443", required: true, helpText: "The Kubernetes API server endpoint." },
        { name: "token", label: "Bearer Token", type: "password" as const, placeholder: "sha256~... or eyJ...", required: true, helpText: "Your authentication token." },
        { name: "name", label: "Connection Name", type: "text" as const, placeholder: "my-cluster (optional)", required: false, helpText: "A friendly name for this cluster." },
        { name: "namespace", label: "Default Namespace", type: "text" as const, placeholder: "default", required: false },
        { name: "skipTLSVerify", label: "Skip TLS Verification", type: CHECKBOX, required: false, helpText: "Enable for self-signed certificates." },
      ],
      helpText: "Paste your bearer token and API server URL to connect instantly.",
    },
    {
      id: "kubeconfig", name: "Kubeconfig", icon: "file", provider: "all",
      description: "Import a kubeconfig file to add one or more clusters. Supports all auth mechanisms including exec plugins.",
      fields: [
        { name: "kubeconfig", label: "Kubeconfig YAML", type: "textarea" as const, placeholder: "Paste your kubeconfig YAML here, or drag & drop the file...", required: true, helpText: "The contents of your ~/.kube/config or a downloaded kubeconfig file." },
      ],
      recommended: true,
      helpText: "EKS detected! Run: aws eks update-kubeconfig --name <cluster> --region <region>\nThen paste the contents of ~/.kube/config here.",
      helpUrl: "https://docs.aws.amazon.com/eks/latest/userguide/create-kubeconfig.html",
    },
    {
      id: "serviceaccount", name: "Service Account", icon: "robot", provider: "all",
      description: "Generate a short-lived token from an existing ServiceAccount in the current cluster.",
      fields: [
        { name: "namespace", label: "Namespace", type: "text" as const, placeholder: "default", required: true },
        { name: "name", label: "ServiceAccount Name", type: "text" as const, placeholder: "my-sa", required: true },
      ],
      helpText: "Creates a 1-hour token for the specified ServiceAccount via the TokenRequest API.",
    },
    {
      id: "bulk", name: "Bulk Connect", icon: "list", provider: "all",
      description: "Paste a list of clusters - one per line - with each cluster's own URL and token. Handles hundreds to thousands of clusters at once.",
      fields: [
        { name: "clusterList", label: "Cluster List (one per line)", type: "textarea" as const, placeholder: "# URL  TOKEN  [NAME]\nhttps://api.cluster1.example.com:6443  sha256~abc123  prod-east\nhttps://api.cluster2.example.com:6443  eyJhbGciOi...  prod-west\nhttps://10.0.1.50:6443,dGVzdC10b2tlbg==,staging-1", required: true, helpText: "One cluster per line. Format: URL TOKEN [NAME]. Separate with spaces, tab, or comma. Lines starting with # are comments." },
        { name: "namePrefix", label: "Name Prefix", type: "text" as const, placeholder: "prod-", required: false, helpText: "Optional prefix for generated cluster names." },
        { name: "skipTLSVerify", label: "Skip TLS Verification", type: CHECKBOX, required: false },
        { name: "skipValidation", label: "Skip Validation (import without probing)", type: CHECKBOX, required: false, helpText: "Add clusters without checking reachability. Use when some are behind VPN." },
      ],
      helpText: "Connect to your entire fleet at once. Each cluster has its own URL + token.",
    },
    {
      id: "bootstrap", name: "Bootstrap Agent (optional)", icon: "shield-check", provider: "all",
      description: "Creates a kubeglass-agent ServiceAccount in each cluster using your short-lived token. The agent has a non-expiring token so you don't need to re-authenticate. Requires permissions to create namespaces, SAs, and RBAC.",
      fields: [
        { name: "clusterList", label: "Cluster List (one per line)", type: "textarea" as const, placeholder: "# URL  TOKEN  [NAME]\nhttps://api.cluster1.example.com:6443  sha256~abc123  prod-east\nhttps://api.cluster2.example.com:6443  sha256~def456  prod-west", required: true, helpText: "One cluster per line: URL TOKEN [NAME]. Use your short-lived console tokens - KubeGlass will create a persistent ServiceAccount in each cluster." },
        { name: "clusterRole", label: "Cluster Access Level", type: "text" as const, placeholder: "view", required: false, helpText: "ClusterRole to bind: 'view' (read-only, default), 'edit', 'admin', or 'cluster-admin'. You can also specify a custom ClusterRole name." },
        { name: "namePrefix", label: "Name Prefix", type: "text" as const, placeholder: "prod-", required: false, helpText: "Optional prefix for generated cluster names." },
        { name: "skipTLSVerify", label: "Skip TLS Verification", type: CHECKBOX, required: false },
      ],
      helpText: "\u26a0 This creates resources (Namespace, ServiceAccount, ClusterRole, ClusterRoleBinding, Secret) in each cluster. Your token needs permissions to create these. Use when you want non-expiring access and your team approves.",
    },
    {
      id: "sso", name: "SSO / OIDC", icon: "log-in", provider: "all",
      description: "Sign in once with your identity provider (Entra ID, Okta, Google, Keycloak, Dex) and connect to all clusters that trust it. No console or token copy-paste needed.",
      fields: [
        { name: "issuerURL", label: "OIDC Issuer URL", type: "url" as const, placeholder: "https://login.microsoftonline.com/<tenant-id>/v2.0", required: true, helpText: "Your identity provider's OpenID Connect issuer URL. For Entra ID: https://login.microsoftonline.com/<tenant-id>/v2.0" },
        { name: "clientID", label: "Client ID", type: "text" as const, placeholder: "12345678-abcd-...", required: true, helpText: "The OAuth2 client (application) ID registered in your IdP for KubeGlass." },
        { name: "clientSecret", label: "Client Secret", type: "password" as const, placeholder: "", required: false, helpText: "Client secret (if your IdP requires it). Not needed for PKCE-capable IdPs." },
        { name: "clusterList", label: "Cluster API Servers (one per line)", type: "textarea" as const, placeholder: "# URL [NAME]\nhttps://api.cluster1.example.com:6443  prod-east\nhttps://api.cluster2.example.com:6443  prod-west", required: true, helpText: "List of cluster API server URLs to connect to. These clusters must trust the same OIDC issuer. Format: URL [NAME], one per line." },
        { name: "scopes", label: "Extra Scopes", type: "text" as const, placeholder: "openid,email,profile", required: false, helpText: "Comma-separated OAuth2 scopes. Default: openid. Add 'email' or 'profile' if your clusters use those claims." },
        { name: "skipTLSVerify", label: "Skip TLS Verification", type: CHECKBOX, required: false },
      ],
      helpText: "If your clusters are configured to trust an OIDC provider (Entra ID, Okta, Google, etc.), KubeGlass can authenticate you via SSO. You sign in once - no need to visit any console.",
    },
    {
      id: "directory", name: "Scan Directory", icon: "folder", provider: "all",
      description: "Point to a directory on the server containing kubeconfig files. KubeGlass will scan and import all of them automatically.",
      fields: [
        { name: "path", label: "Directory Path", type: "text" as const, placeholder: "/home/user/.kube/configs/", required: true, helpText: "Absolute path on the server to scan for kubeconfig files (*.yaml, *.yml, *.conf, config)." },
        { name: "recursive", label: "Scan Subdirectories", type: CHECKBOX, required: false, helpText: "Recursively scan nested directories." },
        { name: "skipValidation", label: "Skip Validation", type: CHECKBOX, required: false, helpText: "Import without probing each cluster." },
      ],
      helpText: "Scan a directory for kubeconfig files generated by Terraform, Ansible, or your provisioning tool.",
    },
    {
      id: "multikubeconfig", name: "Multi-Kubeconfig", icon: "files", provider: "all",
      description: "Upload or paste multiple kubeconfig files at once. Each file can contain multiple contexts - all will be imported.",
      fields: [
        { name: "kubeconfigs", label: "Kubeconfig Files (paste all, separated by ---)", type: "textarea" as const, placeholder: "# Paste kubeconfig YAML files separated by ---\\napiVersion: v1\\nkind: Config\\n...", required: true, helpText: "Paste one or more kubeconfig YAML files, separated by '---' on its own line." },
        { name: "skipValidation", label: "Skip Validation", type: CHECKBOX, required: false },
      ],
      helpText: "Import multiple kubeconfig files in one go. Separate files with '---'.",
    },
  ];
}

/** GET /api/v1/contexts/health-summary (api.ContextHealthSummary): which demo clusters answer. */
function demoContextsHealth() {
  return {
    contexts: demoContexts().map((c, i) => {
      const reason = DEMO_UNREACHABLE[c.name];
      if (reason === "not signed in yet") return { context: c.name, reachable: false, latencyMs: 0, notChecked: true };
      if (reason) return { context: c.name, reachable: false, latencyMs: 0, error: reason };
      return { context: c.name, reachable: true, latencyMs: 40 + i * 35 };
    }),
    timestamp: new Date().toISOString(),
  };
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/contexts", () => envelope(demoContexts())],
  ["/api/v1/contexts/health-summary", () => envelope(demoContextsHealth())],
  ["/api/v1/connect/methods", () => envelope(demoConnectMethods())],
];
