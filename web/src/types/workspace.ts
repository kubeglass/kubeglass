// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Workspace types: undo entries and workspace tabs.

// Undo System Types

/** A snapshot of a resource before a destructive action. */
export interface UndoEntry {
  readonly id: string;
  readonly action: 'delete' | 'scale' | 'update' | 'restart' | 'rollback';
  readonly resourceKind: string;
  readonly resourceName: string;
  readonly namespace: string;
  /** The cluster (kubeconfig context) the object is on, where an undo applies the snapshot. */
  readonly cluster: string;
  /** Full YAML/JSON snapshot of the resource before the action; for a delete, as it can be created again (lib/undo). */
  readonly snapshot: string;
  /** The object's API path, read before a delete is undone: it may still be being deleted. */
  readonly objectPath?: string;
  /** The path of the object's scale subresource, where a scale is undone. */
  readonly scalePath?: string;
  /** Previous replica count for scale actions. */
  readonly previousReplicas?: number;
  /** The replica count a scale asked for, for its toast. */
  readonly replicas?: number;
  readonly timestamp: number;
  /** Whether the undo window is still active. */
  readonly expired: boolean;
}

// Workspace Tabs Types

/** A tab in the workspace tab bar. */
export interface WorkspaceTab {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly icon?: string;
  readonly kind?: string;
  readonly pinned: boolean;
  /**
   * Preview (transient) tabs are shown in italic and auto-evicted when
   * the preview limit is exceeded. Double-clicking or explicitly "keeping"
   * a tab promotes it to permanent (`preview: false`).
   */
  readonly preview: boolean;
  /** Timestamp of last activation. */
  readonly lastActive: number;
}
