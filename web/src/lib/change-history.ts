// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What the change history can say about the time before KubeGlass ran:
 * whether it has read the cluster's own records (internal/changes/
 * history.go), and when a change's time is worked out rather than
 * recorded.
 */
import { type ChangeEntry, type ChangesData, type HistoryState, type PartlyCovered, RECORDED_KINDS } from "@/hooks/observability/useChanges";
import { sentenceGap, t } from "@/i18n";
import { formatWhen } from "@/lib/change-text";
import { joinWords, kindsText } from "@/lib/kinds-text";
import { formatAge, formatClockTime } from "@/lib/utils";

/**
 * Every record the history reads, for lists across kinds: CronJobs too,
 * whose pod templates say which config they use.
 */
export const ALL_RECORDS = ["deployments", "replicasets", "statefulsets", "daemonsets", "cronjobs", "controllerrevisions", "helmreleases", "configmaps", "secrets"] as const;

/** The workloads whose pod templates say which ConfigMaps and Secrets the history follows. */
const CONFIG_USERS = ["deployments", "statefulsets", "daemonsets", "cronjobs"];

/** The records an object's history reads, by its resource; none for kinds whose past the cluster doesn't keep. */
export const RECORDS_OF: Readonly<Record<string, readonly string[]>> = {
  deployments: ["deployments", "replicasets"],
  statefulsets: ["statefulsets", "controllerrevisions"],
  daemonsets: ["daemonsets", "controllerrevisions"],
  configmaps: ["configmaps", ...CONFIG_USERS],
  secrets: ["secrets", ...CONFIG_USERS],
};

/**
 * Whether the records were read: "unknown" when nothing reads them (an
 * older server, or a cluster not recorded), "reading", "read", or "unread"
 * when some couldn't be.
 */
export type RecordsRead = "unknown" | "reading" | "read" | "unread";

export function recordsRead(history: HistoryState | undefined, records: readonly string[]): RecordsRead {
  if (!history?.state) return "unknown";
  if (history.state === "reading") return "reading";
  return records.some((r) => history.unread?.includes(r)) ? "unread" : "read";
}

const RECORD_NAMES: Record<string, string> = {
  deployments: "Deployments", replicasets: "ReplicaSets", statefulsets: "StatefulSets", daemonsets: "DaemonSets",
  controllerrevisions: "ControllerRevisions", configmaps: "ConfigMaps", secrets: "Secrets", cronjobs: "CronJobs",
};

/** Records in words: "ReplicaSets and Helm releases". */
const recordsText = (records: readonly string[]) => joinWords(records.map((r) => (r === "helmreleases" ? t("changes.helmReleases") : RECORD_NAMES[r] ?? r)));

/** The records that couldn't be read, among records, in words: "ReplicaSets and Helm releases". */
export function unreadText(history: HistoryState | undefined, records: readonly string[] = ALL_RECORDS): string {
  return recordsText((history?.unread ?? []).filter((r) => records.includes(r)));
}

/** What GET /api/v1/changes says of the kinds KubeGlass records. */
type Recording = Pick<ChangesData, "unrecorded" | "partlyRecorded">;

const EVERY_KIND = Object.values(RECORDED_KINDS);
const everyKind = (kinds: readonly string[]) => EVERY_KIND.every((k) => kinds.includes(k));

/** Whether KubeGlass records changes to none of the kinds it records, in the namespace asked for or anywhere. */
export function recordsNothing(recording: Recording | undefined): boolean {
  return everyKind(recording?.unrecorded ?? []);
}

/**
 * Why KubeGlass records no changes to kinds (resources, "deployments") in
 * namespace, or with none in any namespace: its credentials may not list
 * them there, or they let it list them in more namespaces than it watches
 * one by one and namespace is left out. "" for no kinds. When it records
 * nothing anywhere, it says how to name the namespaces to record.
 */
export function unrecordedText(kinds: readonly string[], recording: Recording | undefined, namespace?: string): string {
  if (kinds.length === 0) return "";
  const all = everyKind(kinds);
  if (!namespace) return all ? t("changes.notRecordedAnywhere") + sentenceGap() + t("changes.notRecordedAnywhereHint") : t("changes.kindsNotRecordedAnywhere", { kinds: kindsText(kinds) });
  const leftOut = kinds.filter((k) => recording?.partlyRecorded?.some((p) => p.resource === k && p.leftOut?.includes(namespace)));
  const refused = kinds.filter((k) => !leftOut.includes(k));
  const out: string[] = [];
  if (refused.length) out.push(all && !leftOut.length ? t("changes.notRecordedHere") : t("changes.kindsNotRecordedHere", { kinds: kindsText(refused) }));
  if (leftOut.length) out.push(all && !refused.length ? t("changes.leftOutHere") : t("changes.kindsLeftOutHere", { kinds: kindsText(leftOut) }));
  return out.join(sentenceGap());
}

/** Namespaces in words, "shop, pay, web and 2 more", or "some namespaces" when none may be named to you. */
const namespacesText = (namespaces: readonly string[] | null) => (namespaces?.length ? kindsText(namespaces, 3) : t("changes.someNamespaces"));

/** Entries grouped by the namespaces they name, in order. */
function byNamespaces(list: readonly PartlyCovered[]): Map<string, { namespaces: string[] | null; resources: string[] }> {
  const groups = new Map<string, { namespaces: string[] | null; resources: string[] }>();
  for (const p of list) {
    const key = (p.namespaces ?? []).join(" ");
    const group = groups.get(key) ?? { namespaces: p.namespaces, resources: [] };
    group.resources.push(p.resource);
    groups.set(key, group);
  }
  return groups;
}

/**
 * What KubeGlass records, and reads of the cluster's records, in some
 * namespaces only, for a list across namespaces: the kinds by the
 * namespaces they are recorded in, how many namespaces it leaves out, and
 * the records read in other namespaces than those. "" when it records each
 * kind everywhere or nowhere.
 */
export function partlyText(recording: Recording | undefined, history: HistoryState | undefined): string {
  const partly = recording?.partlyRecorded ?? [];
  const recorded = byNamespaces(partly);
  const out: string[] = [];
  for (const { namespaces, resources } of recorded.values()) {
    const where = namespacesText(namespaces);
    out.push(everyKind(resources) ? t("changes.recordedOnlyIn", { namespaces: where }) : t("changes.kindsRecordedOnlyIn", { kinds: kindsText(resources), namespaces: where }));
  }
  const leftOut = Math.max(0, ...partly.map((p) => p.leftOutCount ?? 0));
  if (leftOut > 0) out.push(t("changes.namespacesLeftOut", { count: leftOut }));
  return [...out, ...partlyReadText(recorded, history)].join(sentenceGap());
}

/** The records read in some namespaces only, other than those kinds are recorded in (recorded, byNamespaces'), which go without saying. */
function partlyReadText(recorded: ReadonlyMap<string, unknown>, history: HistoryState | undefined): string[] {
  return [...byNamespaces(history?.partlyRead ?? [])]
    .filter(([key]) => !recorded.has(key))
    .map(([, { namespaces, resources }]) => t("changes.recordsReadOnlyIn", { records: recordsText(resources), namespaces: namespacesText(namespaces) }));
}

/**
 * Why KubeGlass records no changes to some kinds in namespaces, those a
 * page lists the changes of (an application's, a project's), from their
 * answers merged (hooks/cluster/useNamespacesData mergeRecording and
 * mergeHistory): of one, what the Timeline says of it; of several, the
 * kinds it records in none of them and why, then, as partlyText says them,
 * those it records in some of them only, how many of them it leaves out,
 * and the records read in some of them only. "" when it records every
 * kind in all of them and reads its records in all or none.
 */
export function namespacesUnrecordedText(recording: Recording | undefined, history: HistoryState | undefined, namespaces: readonly string[]): string {
  const none = recording?.unrecorded ?? [];
  if (namespaces.length < 2) return namespaces.length ? unrecordedText(none, recording, namespaces[0]) : "";
  const partly = recording?.partlyRecorded ?? [];
  const leftOut = none.filter((k) => partly.some((p) => p.resource === k && namespaces.every((ns) => p.leftOut?.includes(ns))));
  const refused = none.filter((k) => !leftOut.includes(k));
  const all = everyKind(none);
  const out: string[] = [];
  if (refused.length) out.push(all && !leftOut.length ? t("changes.notRecordedInThese") : t("changes.kindsNotRecordedInThese", { kinds: kindsText(refused) }));
  if (leftOut.length) out.push(all && !refused.length ? t("changes.leftOutThese") : t("changes.kindsLeftOutThese", { kinds: kindsText(leftOut) }));
  const recorded = byNamespaces(partly.filter((p) => !none.includes(p.resource)));
  for (const { namespaces: where, resources } of recorded.values()) {
    const at = namespacesText(where);
    out.push(everyKind(resources) ? t("changes.recordedOnlyIn", { namespaces: at }) : t("changes.kindsRecordedOnlyIn", { kinds: kindsText(resources), namespaces: at }));
  }
  // Of the kinds not left out of every one of them, how many of them it leaves out.
  const count = Math.max(0, ...partly.filter((p) => !leftOut.includes(p.resource)).map((p) => p.leftOutCount ?? 0));
  if (count > 0) out.push(t("changes.namespacesLeftOut", { count }));
  return [...out, ...partlyReadText(recorded, history)].join(sentenceGap());
}

type ChangeTime = Pick<ChangeEntry, "time" | "timeEstimated" | "until">;

/** "3m ago", or "about 3d ago" when the time is worked out; for one that stands for several updates, the last. */
export function changeAgo(c: ChangeTime): string {
  return t(c.timeEstimated ? "changes.agoAbout" : "changes.ago", { ago: formatAge(c.until ?? c.time) });
}

/** "3m", or "about 3d" when the time is worked out; for one that stands for several updates, the last. */
export function changeAge(c: ChangeTime): string {
  const at = c.until ?? c.time;
  return c.timeEstimated ? t("changes.aboutAge", { age: formatAge(at) }) : formatAge(at);
}

/**
 * The date and time, marked when it is worked out; for one that stands for
 * several updates, from the first to the last.
 */
export function changeWhen(c: ChangeTime, hour12: boolean): string {
  const when = formatWhen(c.time, hour12);
  if (c.until && c.until !== c.time) {
    const from = new Date(c.time);
    const to = new Date(c.until);
    return t("timeline.group.range", { from: when, to: from.toDateString() === to.toDateString() ? formatClockTime(to, hour12) : formatWhen(c.until, hour12) });
  }
  return c.timeEstimated ? t("changes.aboutWhen", { when }) : when;
}

/** "The record of automatic changes starts 2h ago.", when it starts later than the rest. */
export function automaticSinceText(automaticSince: string | undefined): string {
  return automaticSince && !automaticSince.startsWith("0001") ? t("changes.automaticSince", { ago: formatAge(automaticSince) }) : "";
}

/**
 * What an empty list of changes says: read once the cluster's records
 * were read and held nothing recent, else as much as is known, with
 * nothing (that nothing changed while KubeGlass watched) for what the
 * records don't say.
 */
export function emptyChangesText(history: HistoryState | undefined, read: string, nothing = t("changes.emptyRecorded")): string {
  switch (recordsRead(history, ALL_RECORDS)) {
    case "read":
      return read;
    case "reading":
      return t("changes.emptyReading");
    case "unread":
      return nothing + sentenceGap() + t("changes.noteUnread", { records: unreadText(history) });
  }
  return nothing;
}

/** A note under a list of changes while the cluster's records are read, or when some couldn't be; "" otherwise. */
export function historyNote(history: HistoryState | undefined): string {
  switch (recordsRead(history, ALL_RECORDS)) {
    case "reading":
      return t("changes.noteReading");
    case "unread":
      return t("changes.noteUnread", { records: unreadText(history) });
  }
  return "";
}

/**
 * What a page's list of the changes in namespaces says besides them (an
 * application's, a project's), from their answers merged
 * (useNamespacesChanges): the line it shows when empty, and the notes
 * under it, on what KubeGlass doesn't record there and the cluster's
 * records it hasn't read. An empty list says nothing changed only when
 * that is known: not with kinds KubeGlass doesn't record there or records
 * it read in some of them only, nor with some namespaces' changes failed;
 * with no kind recorded, the line is the note. Nothing is said of what is
 * recorded while recording is unset (an answer is on its way) or some
 * namespaces failed, as theirs could change it, and "this namespace" or
 * "these namespaces" wouldn't say which.
 */
export function namespacesChangesText(
  { recording, history, failed }: { recording?: Recording & { namespaces: readonly string[] }; history?: HistoryState; failed?: readonly string[] },
  read: string,
  listed: number,
): { empty: string; notes: string[] } {
  const unrecorded = recording && !failed?.length ? namespacesUnrecordedText(recording, history, recording.namespaces) : "";
  const readNote = recording && listed > 0 ? historyNote(history) : "";
  if (unrecorded && recordsNothing(recording)) return { empty: unrecorded, notes: listed > 0 ? [unrecorded, readNote].filter(Boolean) : [] };
  const notAll = t("changes.emptyNotAll");
  const empty = unrecorded || failed?.length || history?.partlyRead?.length ? emptyChangesText(history, notAll, notAll) : emptyChangesText(history, read);
  return { empty, notes: [unrecorded, readNote].filter(Boolean) };
}
