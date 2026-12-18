// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import type { QueryClient } from "@tanstack/react-query";
import type { ElementType, ReactNode } from "react";

import type { PodMetrics } from "@/types/cluster";

/** How a row's state reads at a glance. */
export type Tone = "ok" | "warn" | "error" | "progress" | "neutral";

/**
 * The server's verdict on an object (internal/status). The UI shows it and
 * translates the codes; it doesn't work status out itself.
 */
export interface Summary {
  tone: Tone;
  /** Pods: kubectl's STATUS text. Other kinds: a code such as Available or Bound. */
  state: string;
  /** "2/3": ready containers, replicas or completions. */
  ready?: string;
  restarts?: number;
  /** A code such as CrashLoop or RolloutStuck; absent when nothing is wrong. */
  problem?: string;
  container?: string;
  /** The cluster's own words. */
  message?: string;
  /** RFC 3339, when the current state or problem began. */
  since?: string;
}

/** A Kubernetes object as lists hold it. */
export interface KubeObject {
  apiVersion?: string;
  kind?: string;
  metadata: {
    name: string;
    namespace?: string;
    uid?: string;
    creationTimestamp?: string;
    deletionTimestamp?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    ownerReferences?: { apiVersion: string; kind: string; name: string; uid: string; controller?: boolean }[];
    resourceVersion?: string;
  };
  [field: string]: unknown;
}

/** One row of a list: the object and what the server says about it. */
export interface Row<T extends KubeObject = KubeObject> {
  obj: T;
  summary?: Summary;
  /** Server-side printer cells, for kinds listed with table=1. */
  cells?: unknown[];
  /**
   * When the summary's problem is that of objects this one owns (a
   * Deployment's crash-looping pods), how many of them have it.
   */
  ownedProblems?: number;
  /**
   * The cluster the row is from, in a list that shows several (the current
   * one's rows too). Absent in a list of the current cluster only.
   */
  cluster?: string;
}

/** Where a kind sits in the sidebar. */
export type Category = "workloads" | "network" | "storage" | "config" | "access" | "cluster" | "custom";

/** Data some columns need besides the objects, provided by the list page. */
export interface ListData {
  /** Pod usage by "namespace/name". */
  podMetrics?: Map<string, PodMetrics>;
  /** Ready and total endpoints by Service "namespace/name", from its EndpointSlices. */
  serviceEndpoints?: Map<string, EndpointCount>;
  /** Node usage by node name, in percent of allocatable. */
  nodeMetrics?: Map<string, NodeUsage>;
  /** Roles bound to ServiceAccounts by name in their subjects, by "namespace/name". */
  serviceAccountRoles?: Map<string, BoundRole[]>;
}

export interface EndpointCount {
  ready: number;
  total: number;
}

export interface NodeUsage {
  cpuPercent: number;
  memoryPercent: number;
}

/** A role a binding grants to a subject. */
export interface BoundRole {
  kind: "Role" | "ClusterRole";
  name: string;
  /** A RoleBinding's namespace is where its Role lives and where the role applies. */
  binding: { kind: "RoleBinding" | "ClusterRoleBinding"; name: string; namespace?: string };
}

export interface Column<T extends KubeObject = KubeObject> {
  id: string;
  /** Header text; a function so it follows the language. */
  header: () => string;
  /** Sort key. Columns without one can't be sorted. */
  sort?: (row: Row<T>, data: ListData) => string | number | undefined;
  /** Cell content; text by default. */
  cell: (row: Row<T>) => ReactNode;
  /** Plain text for filtering, copying and export; defaults to the sort key. */
  text?: (row: Row<T>, data: ListData) => string;
  align?: "start" | "end";
  /** CSS grid track, e.g. "minmax(6rem, 1fr)" or "5rem". */
  width?: string;
  /** Monospace values (names, IPs, quantities). */
  mono?: boolean;
  /** Words that don't fit wrap onto a second line instead of being cut short (a translated type or state). */
  wrap?: boolean;
  /** Hidden until the user turns it on (kubectl -o wide). */
  wide?: boolean;
  /** Left out while no row has a value, such as a zone on a cluster without zones. */
  hideEmpty?: boolean;
  /**
   * When the list is narrow, which columns make way first (DataColumn's
   * priority): 2 next to the age (ready), 3 with restarts and the namespace,
   * 4 with CPU and memory; columns without one go first.
   */
  priority?: 2 | 3 | 4 | 5;
}

/** Things a kind can do, which decide the actions and detail tabs it gets. */
export interface KindFeatures {
  logs?: boolean;
  shell?: boolean;
  portForward?: boolean;
  scale?: boolean;
  restart?: boolean;
  /** Has pods selected by labels or owned (workloads, Services, nodes). */
  pods?: boolean;
}

/** What a kind's actions can use besides the rows. */
export interface ActionContext {
  /** The kind of the rows. */
  kind: KindDef;
  /**
   * Goes to another page. Unsaved work in the pane beside the list asks
   * first; before runs once it may go, for what goes with leaving.
   */
  navigate: (to: string, before?: () => void) => void;
  queryClient: QueryClient;
  /** Shows a dialog over the list until it calls close. */
  dialog: (render: (close: () => void) => ReactNode) => void;
}

/**
 * What an action needs the user to be allowed, as the API server checks
 * it: a verb on the kind's own resource, unless it names another (running
 * a CronJob creates a Job).
 */
export interface ActionNeed {
  verb: string;
  resource?: string;
  group?: string;
  subresource?: string;
  /**
   * The KubeAction whose words a refusal uses ("pod:logs"), or the part of
   * it after the colon for the kind's own ("scale" is deployment:scale in
   * a Deployment's list).
   */
  action?: string;
}

/**
 * Something you can do to objects of one kind from its list: cordon a node,
 * port-forward a Service. Shown in the row's menu, and for a selection
 * when bulk is set.
 */
export interface KindAction<T extends KubeObject = KubeObject> {
  id: string;
  label: () => string;
  icon?: ElementType;
  /** Offered for this row; all rows when absent. */
  when?: (row: Row<T>) => boolean;
  danger?: boolean;
  /** Offered for several selected rows at once. */
  bulk?: boolean;
  /** Changes the cluster, so hidden in read-only mode. */
  mutates?: boolean;
  /**
   * Runs on each row's own cluster (row.cluster), so a list that shows
   * several clusters offers it for the rows of all of them. The others are
   * offered for the current cluster's rows only.
   */
  anyCluster?: boolean;
  /** The list key that runs it on the focused row (or the selection), e.g. "s" or "K" for Shift-K. */
  key?: string;
  /** What it needs the user to be allowed: the row's menu says why when they aren't, and its key refuses. */
  needs?: ActionNeed;
  run: (rows: Row<T>[], ctx: ActionContext) => Promise<void> | void;
}

/** Hand-written parts of a built-in kind's list. */
export interface KindExtras {
  columns?: Column[];
  actions?: KindAction[];
  /** Sort when the user hasn't picked one, e.g. newest Events first. */
  defaultSort?: { column: string; dir: "asc" | "desc" };
  /**
   * The first column, when an object's own name isn't what people look for:
   * an Event's row names and links to the object it's about.
   */
  primary?: PrimaryColumn;
  /**
   * Rows that need attention besides those the server's summary says so
   * of, for z and the list's attention button: Warning events.
   */
  attention?: (row: Row) => boolean;
}

export interface PrimaryColumn {
  header: () => string;
  text: (row: Row) => string;
  /**
   * Where the column's text links, when it names another object: an
   * event's involved object (no link when that has no page). The row
   * still opens its own object, as Enter does.
   */
  link?: (row: Row) => string | undefined;
  /**
   * On a phone, a line under the first column for what the kind's columns
   * say on a wide screen: an event's type, reason and message.
   */
  phoneLine?: (row: Row) => ReactNode;
  /** On a phone, the id of the kind's column shown in the age's place: an event's Last seen. */
  phoneTime?: string;
}

export interface KindDef<T extends KubeObject = KubeObject> {
  /** The address segment: kubectl's resource name, plural or plural.group. */
  id: string;
  group: string;
  version: string;
  /** Plural resource name, as in the API path. */
  resource: string;
  kind: string;
  namespaced: boolean;
  shortNames: string[];
  category: Category;
  icon: ElementType;
  /** Sidebar and header label; built-in kinds translate theirs. */
  label: () => string;
  /** Columns between Name and Age. Absent: the server's printer columns. */
  columns?: Column<T>[];
  actions?: KindAction<T>[];
  defaultSort?: { column: string; dir: "asc" | "desc" };
  primary?: PrimaryColumn;
  attention?: (row: Row) => boolean;
  features: KindFeatures;
  /** The API server lists it (some kinds are create-only). */
  listable: boolean;
  /** The API server takes new objects of it (create verb). */
  creatable: boolean;
  /** Built in, or found through discovery. */
  builtin: boolean;
  /**
   * Comes with an add-on, not with Kubernetes (the VerticalPodAutoscaler):
   * known like a built-in kind, but only there once discovery says the
   * cluster serves it.
   */
  addon?: boolean;
  /**
   * Listed in the sidebar. Kubernetes' own kinds that aren't in BUILTIN_KINDS
   * (flow control, CSR, ...) are reachable from the palette and the kinds
   * index but don't crowd the sidebar.
   */
  inSidebar: boolean;
}

