// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useMemo } from "react";

import { type ChangeEntry, useChanges } from "@/hooks/observability/useChanges";
import { t } from "@/i18n";
import { formatAge } from "@/lib/utils";

/**
 * When each of a Deployment's revisions rolled out, as the History tab
 * says, by revision: a ReplicaSet a rollback or a template put back brings
 * back was made long before, so its age isn't the revision's. Only the
 * changes of the object with uid count: one deleted and made again under
 * the name had revisions of its own.
 */
export function useRevisionTimes(namespace: string, name: string, uid: string | undefined, enabled = true): ReadonlyMap<number, ChangeEntry> {
  const { data: history } = useChanges({ resource: "deployments", namespace, name, automatic: true }, { enabled: enabled && !!name });
  return useMemo(() => {
    const at = new Map<number, ChangeEntry>();
    for (const c of history?.changes ?? []) if (c.revision && !at.has(c.revision) && (!c.uid || !uid || c.uid === uid)) at.set(c.revision, c);
    return at;
  }, [history, uid]);
}

/**
 * A revision's age: since it rolled out, with about when the history
 * estimated it, else since its ReplicaSet was made. date is the time it
 * counts from, unless that is an estimate.
 */
export function revisionAge(change: ChangeEntry | undefined, created: string | undefined): { text: string; title?: string; date?: string } {
  if (change) {
    const age = formatAge(change.time);
    return change.timeEstimated ? { text: t("changes.aboutAgeShort", { age }), title: t("changes.aboutAge", { age }) } : { text: age, date: change.time };
  }
  return created ? { text: formatAge(created), date: created } : { text: "" };
}
