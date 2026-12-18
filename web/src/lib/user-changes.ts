// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What the user changed through KubeGlass in the last minutes, in this tab.
 * A workload whose pod was just deleted, or that was just restarted, scaled
 * or upgraded, can be Unavailable for a moment while it does what was asked;
 * the problem alerts give it time before calling that news (ProblemAlerts).
 */

/** How long a change is remembered: longer than any wait that asks about it. */
const KEPT_MS = 5 * 60_000;

interface UserChange {
  cluster: string;
  namespace: string;
  /** The object's name, or the Helm release's. */
  name: string;
  /** A Helm release: the objects it made are named after it. */
  release: boolean;
  at: number;
}

let changes: UserChange[] = [];

const OBJECT = /^\/api\/v1\/namespaces\/([^/?]+)\/[^/?]+\/([^/?]+)/;
const RELEASE = /^\/api\/v1\/helm\/releases\/([^/?]+)\/([^/?]+)/;

/**
 * Notes a request that changed something: path is the API path the request
 * went to (with its query), on cluster. Dry runs change nothing.
 */
export function noteUserChange(path: string, cluster: string, now = Date.now()): void {
  if (!cluster || /[?&]dryRun=/.test(path)) return;
  const release = RELEASE.exec(path);
  const object = release ?? OBJECT.exec(path);
  if (!object) return;
  changes = changes.filter((c) => now - c.at < KEPT_MS);
  changes.push({ cluster, namespace: decodeURIComponent(object[1]!), name: decodeURIComponent(object[2]!), release: !!release, at: now });
}

/**
 * When the user last changed the object name in namespace of cluster, or
 * something of it: its pods and ReplicaSets, named after it (web-6f8c…),
 * or the Helm release it is part of (podinfo for podinfo-api). Undefined
 * when they didn't in the last minutes.
 */
/**
 * What Kubernetes adds to a workload's name for what it makes: a
 * ReplicaSet's template hash and a pod's random suffix (from its alphabet,
 * without vowels, so no word), a StatefulSet pod's ordinal or a CronJob
 * Job's time. web-6f8c9d7b4-x2k4p and web-0 are web's; web-api isn't.
 */
const MADE_SUFFIX = /^(?:[bcdfghjklmnpqrstvwxz2456789]{5,10}|\d+)(?:-[bcdfghjklmnpqrstvwxz2456789]{5})?$/;

export function lastUserChange(cluster: string, namespace: string | undefined, name: string, now = Date.now()): number | undefined {
  let last: number | undefined;
  for (const c of changes) {
    if (c.cluster !== cluster || c.namespace !== (namespace ?? "") || now - c.at >= KEPT_MS) continue;
    const of = c.name === name || (c.name.startsWith(`${name}-`) && MADE_SUFFIX.test(c.name.slice(name.length + 1))) || (c.release && name.startsWith(`${c.name}-`));
    if (of && (last === undefined || c.at > last)) last = c.at;
  }
  return last;
}

/** Forgets every change (tests). */
export function clearUserChanges(): void {
  changes = [];
}
