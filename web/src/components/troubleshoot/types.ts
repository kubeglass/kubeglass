// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Shared types and helper utilities used across all troubleshoot step
 * generators and the TroubleshootPanel shell component.
 */
import { t } from "@/i18n";
import { apiClient, P } from "@/lib/api";
import { plainError } from "@/lib/plain-error";
import type { ContainerStatus, KubeEvent } from "@/types/kubernetes";


export interface TroubleshootPanelProps {
  /** Kubernetes resource kind (e.g. "Pod", "Deployment", "Service"). */
  resourceKind: string;
  /** Name of the resource to troubleshoot. */
  resourceName: string;
  /** Namespace the resource lives in. */
  namespace: string;
  /** The full resource object for client-side analysis. */
  resource: Record<string, unknown>;
  /** The namespace's pods as the page has them (usePodsReader); without it the steps list them. */
  readPods?: () => Promise<unknown[]>;
}

/** Possible result states for a single diagnostic step. */
export type StepStatus = "pending" | "checking" | "pass" | "warn" | "fail" | "error";

/** A single diagnostic step with its run logic and result. */
export interface TroubleshootStep {
  /** Unique identifier for this step. */
  id: string;
  /** Human-readable title shown in the UI. */
  title: string;
  /** Detailed description of what this step checks. */
  description: string;
  /** Current status of the step. */
  status: StepStatus;
  /** Result detail text after the step completes. */
  detail: string;
  /** Optional action button (e.g. "View Logs"). */
  action?: { label: string; onClick: () => void };
  /** Whether the detail section is expanded. */
  expanded: boolean;
}

/** Callback signature used by step runners to update a single step. */
export type StepUpdater = (id: string, patch: Partial<TroubleshootStep>) => void;


/**
 * A kind's objects in namespace, from the list every kind's page reads
 * (GET /api/v1/objects/{group}/{version}/{resource}): the server has no
 * typed list route for most kinds. group is "" for the core group.
 */
export async function listObjectsIn<T>(group: string, version: string, resource: string, namespace: string, signal?: AbortSignal): Promise<T[]> {
  const res = await apiClient.get<{ data?: T[] }>(`/api/v1/objects/${P(group || "_core")}/${P(version)}/${P(resource)}?${new URLSearchParams({ namespace })}`, { signal });
  return res?.data ?? [];
}

/**
 * Safely access a deeply-nested property from an unknown object.
 * Returns `undefined` if any segment is missing.
 */
export function getNestedValue(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, key) => {
    if (acc !== null && acc !== undefined && typeof acc === "object") {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, obj);
}

/** Extract a human-readable pod status from a resource object. */
export function extractPodStatus(resource: Record<string, unknown>): string {
  const containerStatuses = getNestedValue(resource, "status.containerStatuses") as ContainerStatus[] | undefined;
  if (containerStatuses) {
    for (const cs of containerStatuses) {
      if (cs.state.waiting?.reason) return cs.state.waiting.reason;
      if (cs.state.terminated?.reason) return cs.state.terminated.reason;
    }
  }
  return (getNestedValue(resource, "status.phase") as string) ?? "Unknown";
}

/**
 * Fetch events for a specific resource from the API; with uid (eventsUID),
 * only this object's, not those of an earlier one of its name, which would
 * blame a healthy pod for its predecessor's image pull errors. It throws
 * when they can't be read: an empty list would pass the check.
 */
export async function fetchResourceEvents(
  namespace: string,
  kind: string,
  name: string,
  signal?: AbortSignal,
  uid?: string,
): Promise<KubeEvent[]> {
  // Cluster-scoped resources have no namespace. The kind is filtered here
  // because callers may pass the lowercase URL kind and field selectors
  // are case-sensitive.
  const res = await apiClient.get<{ data?: KubeEvent[] }>("/api/v1/events", {
    params: { ...(namespace ? { namespace } : {}), involvedName: name, ...(uid ? { involvedUID: uid } : {}) },
    signal,
  });
  const k = kind.toLowerCase();
  return (res?.data ?? []).filter((e) => e.involvedObject.kind.toLowerCase() === k);
}

/** An events check's detail when the events couldn't be read. */
export const eventsUnreadable = (e: unknown) => t("troubleshootPanel.eventsUnreadable", { reason: plainError(e).cause });

/** Small async delay for visual step progression. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
