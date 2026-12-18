// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Canonical icon-map for Kubernetes resource kinds.
 *
 * Both the Sidebar and the Command Palette import from here so the
 * icon choices stay in sync across the entire UI.
 */
import {
  ArrowLeftRight,
  Box,
  Clock,
  Container,
  FileKey,
  FolderKey,
  Globe,
  HardDrive,
  Layers,
  Lock,
  Network,
  Server,
  Shield,
  Timer,
  Users,
} from "lucide-react";
import type { ElementType } from "react";

/**
 * Map a lowercase Kubernetes kind to its preferred Lucide icon.
 *
 * Keys are always lowercase - callers should normalize with
 * `kind.toLowerCase()` before lookup.
 *
 * Uses `as const satisfies` so TypeScript preserves the literal key
 * union while still validating every value is an `ElementType`.
 */
export const kindIconMap = {
  pod: Box,
  deployment: Layers,
  replicaset: Layers,
  statefulset: Container,
  daemonset: Server,
  job: Timer,
  cronjob: Clock,
  service: Globe,
  ingress: ArrowLeftRight,
  endpoint: Network,
  endpoints: Network,
  networkpolicy: Lock,
  persistentvolumeclaim: HardDrive,
  persistentvolume: HardDrive,
  storageclass: Layers,
  configmap: FolderKey,
  secret: FileKey,
  serviceaccount: Users,
  node: Server,
  namespace: Layers,
  role: Shield,
  clusterrole: Shield,
  rolebinding: Shield,
  clusterrolebinding: Shield,
} as const satisfies Record<string, ElementType>;

/** The set of known Kubernetes kinds that have a dedicated icon. */
type MappedKind = keyof typeof kindIconMap;

/**
 * Type guard that checks whether a string is a recognized kind in {@link kindIconMap}.
 *
 * @param k - The kind string to test.
 * @returns `true` when `k` is a key of `kindIconMap`.
 */
function isMappedKind(k: string): k is MappedKind {
  return k in kindIconMap;
}

/**
 * Look up the icon for a runtime kind string.
 *
 * Uses a type-guard instead of an unsafe `as` cast so that TypeScript
 * can narrow the key and verify the access is sound.
 *
 * @param kind - Lowercase Kubernetes kind (e.g. `"pod"`).
 * @returns The matching Lucide icon component, or `undefined` for unmapped kinds.
 */
export function getKindIcon(kind: string): ElementType | undefined {
  return isMappedKind(kind) ? kindIconMap[kind] : undefined;
}
