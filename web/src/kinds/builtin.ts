// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The kinds every cluster has, in sidebar order, and the add-on kinds
 * KubeGlass knows as well as those (the VerticalPodAutoscaler). Their
 * columns live in columns/; kinds found through discovery are added by the
 * registry.
 */
import {
  Activity,
  ArrowLeftRight,
  ArrowUpWideNarrow,
  Box,
  Clock,
  Copy,
  Cpu,
  Database,
  FileText,
  FolderTree,
  Gauge,
  Globe,
  HardDrive,
  KeyRound,
  Layers,
  Layers3,
  Link,
  Link2,
  Lock,
  PlayCircle,
  Plug,
  Puzzle,
  Ruler,
  Scaling,
  ScrollText,
  Server,
  ShieldAlert,
  Tag,
  Timer,
  UnfoldVertical,
  UserRound,
  Waypoints,
  Webhook,
} from "lucide-react";
import type { ElementType } from "react";

import { t } from "@/i18n";

import type { Category, KindDef, KindFeatures } from "./types";

interface Spec {
  resource: string;
  kind: string;
  group?: string;
  version?: string;
  namespaced?: boolean;
  shortNames?: string[];
  icon: ElementType;
  features?: KindFeatures;
  addon?: boolean;
}

function define(category: Category, s: Spec): KindDef {
  return {
    id: s.resource,
    group: s.group ?? "",
    version: s.version ?? "v1",
    resource: s.resource,
    kind: s.kind,
    namespaced: s.namespaced ?? true,
    shortNames: s.shortNames ?? [],
    category,
    icon: s.icon,
    label: () => t(`kinds.${s.resource}`),
    features: s.features ?? {},
    listable: true,
    creatable: true,
    builtin: true,
    inSidebar: true,
    ...(s.addon && { addon: true }),
  };
}

const workloads = (s: Spec) => define("workloads", s);
const network = (s: Spec) => define("network", s);
const storage = (s: Spec) => define("storage", s);
const config = (s: Spec) => define("config", s);
const access = (s: Spec) => define("access", s);
const cluster = (s: Spec) => define("cluster", s);

const APPS = "apps";
const RBAC = "rbac.authorization.k8s.io";
const NETWORKING = "networking.k8s.io";
const STORAGE = "storage.k8s.io";
const ADMISSION = "admissionregistration.k8s.io";

export const BUILTIN_KINDS: KindDef[] = [
  workloads({ resource: "pods", kind: "Pod", shortNames: ["po"], icon: Box, features: { logs: true, shell: true, portForward: true } }),
  workloads({ resource: "deployments", kind: "Deployment", group: APPS, shortNames: ["deploy"], icon: Layers, features: { portForward: true, logs: true, scale: true, restart: true, pods: true } }),
  workloads({ resource: "statefulsets", kind: "StatefulSet", group: APPS, shortNames: ["sts"], icon: Database, features: { portForward: true, logs: true, scale: true, restart: true, pods: true } }),
  workloads({ resource: "daemonsets", kind: "DaemonSet", group: APPS, shortNames: ["ds"], icon: Server, features: { portForward: true, logs: true, restart: true, pods: true } }),
  workloads({ resource: "replicasets", kind: "ReplicaSet", group: APPS, shortNames: ["rs"], icon: Copy, features: { portForward: true, logs: true, scale: true, pods: true } }),
  workloads({ resource: "jobs", kind: "Job", group: "batch", icon: PlayCircle, features: { logs: true, pods: true } }),
  workloads({ resource: "cronjobs", kind: "CronJob", group: "batch", shortNames: ["cj"], icon: Clock }),
  workloads({ resource: "horizontalpodautoscalers", kind: "HorizontalPodAutoscaler", group: "autoscaling", version: "v2", shortNames: ["hpa"], icon: Scaling }),
  workloads({ resource: "verticalpodautoscalers", kind: "VerticalPodAutoscaler", group: "autoscaling.k8s.io", version: "v1", shortNames: ["vpa"], icon: UnfoldVertical, addon: true }),

  network({ resource: "services", kind: "Service", shortNames: ["svc"], icon: Globe, features: { portForward: true, pods: true } }),
  network({ resource: "ingresses", kind: "Ingress", group: NETWORKING, shortNames: ["ing"], icon: ArrowLeftRight }),
  network({ resource: "ingressclasses", kind: "IngressClass", group: NETWORKING, namespaced: false, icon: Tag }),
  network({ resource: "networkpolicies", kind: "NetworkPolicy", group: NETWORKING, shortNames: ["netpol"], icon: Lock }),
  network({ resource: "endpointslices", kind: "EndpointSlice", group: "discovery.k8s.io", icon: Waypoints }),

  storage({ resource: "persistentvolumeclaims", kind: "PersistentVolumeClaim", shortNames: ["pvc"], icon: HardDrive }),
  storage({ resource: "persistentvolumes", kind: "PersistentVolume", namespaced: false, shortNames: ["pv"], icon: Database }),
  storage({ resource: "storageclasses", kind: "StorageClass", group: STORAGE, namespaced: false, shortNames: ["sc"], icon: Layers3 }),
  storage({ resource: "csidrivers", kind: "CSIDriver", group: STORAGE, namespaced: false, icon: Plug }),

  config({ resource: "configmaps", kind: "ConfigMap", shortNames: ["cm"], icon: FileText }),
  config({ resource: "secrets", kind: "Secret", icon: KeyRound }),
  config({ resource: "resourcequotas", kind: "ResourceQuota", shortNames: ["quota"], icon: Gauge }),
  config({ resource: "limitranges", kind: "LimitRange", shortNames: ["limits"], icon: Ruler }),
  config({ resource: "poddisruptionbudgets", kind: "PodDisruptionBudget", group: "policy", shortNames: ["pdb"], icon: ShieldAlert }),
  config({ resource: "priorityclasses", kind: "PriorityClass", group: "scheduling.k8s.io", namespaced: false, shortNames: ["pc"], icon: ArrowUpWideNarrow }),
  config({ resource: "runtimeclasses", kind: "RuntimeClass", group: "node.k8s.io", namespaced: false, icon: Cpu }),

  access({ resource: "serviceaccounts", kind: "ServiceAccount", shortNames: ["sa"], icon: UserRound }),
  access({ resource: "roles", kind: "Role", group: RBAC, icon: ScrollText }),
  access({ resource: "rolebindings", kind: "RoleBinding", group: RBAC, icon: Link }),
  access({ resource: "clusterroles", kind: "ClusterRole", group: RBAC, namespaced: false, icon: ScrollText }),
  access({ resource: "clusterrolebindings", kind: "ClusterRoleBinding", group: RBAC, namespaced: false, icon: Link2 }),

  // A node shell is the dock's (when the server allows it), not the list's s key, which opens pods' shells.
  cluster({ resource: "nodes", kind: "Node", namespaced: false, shortNames: ["no"], icon: Server, features: { pods: true } }),
  cluster({ resource: "namespaces", kind: "Namespace", namespaced: false, shortNames: ["ns"], icon: FolderTree }),
  cluster({ resource: "events", kind: "Event", shortNames: ["ev"], icon: Activity }),
  cluster({ resource: "leases", kind: "Lease", group: "coordination.k8s.io", icon: Timer }),
  cluster({ resource: "mutatingwebhookconfigurations", kind: "MutatingWebhookConfiguration", group: ADMISSION, namespaced: false, icon: Webhook }),
  cluster({ resource: "validatingwebhookconfigurations", kind: "ValidatingWebhookConfiguration", group: ADMISSION, namespaced: false, icon: Webhook }),
  cluster({ resource: "apiservices", kind: "APIService", group: "apiregistration.k8s.io", namespaced: false, icon: Plug }),
  cluster({ resource: "customresourcedefinitions", kind: "CustomResourceDefinition", group: "apiextensions.k8s.io", namespaced: false, shortNames: ["crd", "crds"], icon: Puzzle }),
];

/** Sidebar order of the categories. */
export const CATEGORIES: Category[] = ["workloads", "network", "storage", "config", "access", "cluster", "custom"];

/**
 * Well-known add-on groups shown with the built-in category they belong to
 * instead of under Custom.
 */
export const GROUP_CATEGORY: Record<string, Category> = {
  "gateway.networking.k8s.io": "network",
  "snapshot.storage.k8s.io": "storage",
};

/**
 * Kinds the registry leaves out: duplicates of other kinds (events.k8s.io
 * Events are the core Events; metrics.k8s.io is usage, shown in columns) and
 * long-deprecated core types.
 */
export const SKIPPED_GROUPS = new Set(["events.k8s.io", "metrics.k8s.io"]);
export const SKIPPED_CORE_RESOURCES = new Set(["bindings", "componentstatuses"]);
