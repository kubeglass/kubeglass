// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Type definitions for the Universal Cluster Connect system.
 *
 * These types mirror the backend `ConnectHandler` response shapes
 * defined in `internal/api/connect_handlers.go`. They describe the
 * available connection methods, the request payloads for each method,
 * and the unified result envelope returned after a successful connect.
 */

/** A single field definition for a connect method's input form. */
export interface ConnectField {
  readonly name: string;
  readonly label: string;
  readonly type: "text" | "password" | "textarea" | "file" | "url" | "checkbox";
  readonly required: boolean;
  readonly placeholder?: string;
  readonly helpText?: string;
}

/** A connection method advertised by the backend (e.g. token, kubeconfig, SA, bulk). */
export interface ConnectMethod {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly fields: ConnectField[];
  readonly providers?: string[];
  readonly provider?: string;
  readonly recommended?: boolean;
  readonly helpText?: string;
  readonly helpUrl?: string;
}

/** A single connected cluster as returned by the backend. */
export interface ConnectedCluster {
  readonly name: string;
  readonly displayName: string;
  readonly server: string;
  readonly provider?: string;
  readonly kubernetesVersion?: string;
  readonly namespace?: string;
  readonly user?: string;
  readonly isCurrent?: boolean;
  readonly status: "connected" | "unreachable" | "auth_failed" | "unknown" | "error" | "warning";
  /** Why it isn't connected, in English. */
  readonly statusMessage?: string;
  /** The same as a code the page words (connect.rowStatus), with the cluster's, plugin's or network's own words in statusDetail. */
  readonly statusCode?: string;
  readonly statusDetail?: string;
  /** How long the check waited for a credential plugin, for not_checked_plugin. */
  readonly statusSeconds?: number;
  readonly method?: string;
}

/** A context, or a cluster or user it names, saved under another name than the imported one. */
export interface RenamedEntry {
  /** The name the context is saved under. */
  readonly context: string;
  readonly kind: "context" | "cluster" | "user";
  readonly from: string;
  readonly to: string;
}

/** Result envelope for a connect operation. */
export interface ConnectResult {
  readonly clusters: ConnectedCluster[];
  readonly message: string;
  readonly token?: string;
  /** Entries saved under another name, because the kubeconfig has a different one by theirs. */
  readonly renamed?: RenamedEntry[];
  /** What an import left out, and why: a file it can't read, a context naming a cluster or user nobody has. */
  readonly warnings?: ImportWarning[];
  /** How many clusters were added unchecked for lack of time, theirs or their credential plugin's. */
  readonly unchecked?: number;
  /** Contexts KubeGlass had made for the same user at the same server, whose credentials were replaced in place. */
  readonly replaced?: string[];
}

/** A context or file an import left out, as a code and what the page words it with. */
export interface ImportWarning {
  readonly code: "missing_cluster" | "missing_user" | "kubeconfig_user" | "kubeconfig_cluster" | "unreadable" | "too_large" | "read_failed";
  /** The file's name, in a folder. */
  readonly file?: string;
  /** The file's number from 1, among several pasted. */
  readonly fileIndex?: number;
  readonly context?: string;
  /** The cluster or user the context names; for kubeconfig_user and kubeconfig_cluster, the one only the kubeconfig has. */
  readonly name?: string;
  /** The YAML parser's words, for unreadable. */
  readonly detail?: string;
  /** The same in English. */
  readonly message: string;
}

/** The active step in the connect wizard. */
export type ConnectStep = "method" | "form" | "sso-auth" | "result";
