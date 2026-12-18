// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useSyncExternalStore } from "react";

interface ShellNavigationSnapshot {
  routeCommittedKey: string | null;
  suspenseFallbackCount: number;
}

let snapshot: ShellNavigationSnapshot = {
  routeCommittedKey: null,
  suspenseFallbackCount: 0,
};

const listeners = new Set<() => void>();

function emit(next: ShellNavigationSnapshot) {
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot() {
  return snapshot;
}

export function markRouteCommitted(routeKey: string) {
  if (snapshot.routeCommittedKey === routeKey) return;
  emit({
    ...snapshot,
    routeCommittedKey: routeKey,
  });
}

export function pushShellSuspenseFallback() {
  emit({
    ...snapshot,
    suspenseFallbackCount: snapshot.suspenseFallbackCount + 1,
  });
}

export function popShellSuspenseFallback() {
  emit({
    ...snapshot,
    suspenseFallbackCount: Math.max(0, snapshot.suspenseFallbackCount - 1),
  });
}

export function resetShellNavigationProgressState() {
  emit({
    routeCommittedKey: null,
    suspenseFallbackCount: 0,
  });
}

export function useShellNavigationProgress() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}