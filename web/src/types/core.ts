// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Core Kubernetes resource types
//
// Foundational types used across all resource categories.
// Naming convention: Types that would clash with DOM globals
// (e.g. `Node`, `Event`) are prefixed with `Kube` -> `KubeNode`, `KubeEvent`.

/**
 * Generic API response envelope.
 *
 * The backend wraps all list/detail responses in this shape.
 * `data` is optional because the backend may return 204 No Content or
 * an empty body for certain operations, and hooks guard with `?? []`.
 *
 * @template T - The payload type (e.g. `Pod[]`, `Deployment`).
 */
export interface APIEnvelope<T> {
  readonly data?: T;
  readonly meta?: { readonly total?: number; readonly continue?: string; readonly remainingItemCount?: number };
}

/** Standard Kubernetes object metadata present on every resource. */
export interface ObjectMeta {
  readonly name: string;
  readonly namespace?: string;
  readonly uid: string;
  readonly creationTimestamp: string;
  readonly labels?: Record<string, string>;
  readonly annotations?: Record<string, string>;
  readonly resourceVersion?: string;
}

// API Resource Discovery

/** A single resource type discovered via the Kubernetes API discovery endpoint. */
export interface APIResource {
  readonly group: string;
  readonly version: string;
  readonly kind: string;
  readonly name: string;
  readonly namespaced: boolean;
  readonly verbs: string[];
  readonly shortNames?: string[];
}

/**
 * Discovered Kubernetes API group.
 *
 * Uses `preferredVersion` (camelCase) for the preferred API version string.
 */
export interface APIGroupInfo {
  readonly name: string;
  readonly preferredVersion?: string;
  readonly versions: string[];
  readonly resources?: APIResource[];
}

// Dynamic/CRD Resource (generic unstructured)

/**
 * Generic unstructured Kubernetes resource for CRDs and dynamic API calls.
 * @see https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definitions/
 */
export interface DynamicResource {
  readonly apiVersion: string;
  readonly kind: string;
  readonly metadata: ObjectMeta;
  readonly spec?: Record<string, unknown>;
  readonly status?: Record<string, unknown>;
  readonly [key: string]: unknown;
}
