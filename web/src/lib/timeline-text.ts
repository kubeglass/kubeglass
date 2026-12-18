// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A timeline entry in words, and where it leads: what a folded run says
 * ("2,999 ConfigMaps deleted in shop"), and the logs around the time an
 * event or change happened. Also what the timeline couldn't read of events
 * and containers that stopped.
 */
import { logsHref } from "@/components/logs/log-model";
import type { TimelineEntry, TimelineSource } from "@/hooks/observability/useTimeline";
import { sentenceGap, t } from "@/i18n";
import { currentRegistry } from "@/kinds/registry";
import { changeSummary } from "@/lib/change-text";
import { kindsText } from "@/lib/kinds-text";

/** A kind's plural as the sidebar names it ("ConfigMaps"); the kind itself for one the UI doesn't know. */
export function kindPlural(kind: string): string {
  return currentRegistry().resolve(kind)?.label() ?? kind;
}

/**
 * What a folded run comes to: "2,999 ConfigMaps deleted in shop", "6 Pods
 * in shop", or "8 times" when it is one object again and again.
 */
export function groupText(e: TimelineEntry): string {
  const g = e.group;
  const r = e.resource;
  if (!g || !r) return "";
  if (g.names.length <= 1) return t("timeline.times", { count: g.count });
  const params = { count: g.names.length, kinds: kindPlural(r.kind), namespace: r.namespace };
  const where = r.namespace ? "In" : "";
  return t(e.change ? `timeline.group.${e.change.action}${where}` : `timeline.group.objects${where}`, params);
}

/** The keys of what a container that stopped says, by the server's code. */
const STOP_DETAIL: Record<NonNullable<TimelineEntry["code"]>, string> = {
  "container-exited": "timeline.stop.exited",
  "container-oom-killed": "timeline.stop.oomKilled",
  "container-restarted": "timeline.stop.restarted",
  "container-failed": "timeline.stop.exited",
};

/**
 * An entry's title in the UI language: "Container restarted" for a container
 * that stopped and ran again, "Container failed" for one that hasn't
 * (OOMKilled stays, as Kubernetes calls it), an event's reason and a
 * change's action as they are.
 */
export function entryTitle(e: TimelineEntry): string {
  if (e.code === "container-failed") return t("timeline.stop.failedTitle");
  return e.code === "container-exited" || e.code === "container-restarted" ? t("timeline.stop.title") : e.title;
}

/** An entry's own words: a stopped container's in the UI language, an event's message as the cluster wrote it. */
export function entryDetail(e: TimelineEntry): string {
  const key = e.code ? STOP_DETAIL[e.code] : undefined;
  return key && e.params ? t(key, e.params) : e.detail;
}

/** What an entry says happened, in words: a change's fields, an event's message, a run's count. */
export function entryText(e: TimelineEntry): string {
  const own = e.change ? changeSummary(e.change) : entryDetail(e);
  if (!e.group) return own;
  // A run of changes to many objects says it all; for a run of events, or
  // the same change again and again, the newest's words follow.
  const many = e.change && e.group.names.length > 1;
  return [groupText(e), many ? "" : own].filter(Boolean).join(" · ");
}

/**
 * The logs around the time an event or change happened, for a pod or a
 * workload, on the container it names; a container that stopped opens on
 * that run. None for a deleted object, a pod that is gone (podGone, when
 * the pods are known) or a run of entries.
 */
export function entryLogsHref(e: TimelineEntry, podGone?: (namespace: string, name: string) => boolean): string | undefined {
  const r = e.resource;
  if (!r || e.group || e.change?.action === "deleted") return undefined;
  if (r.kind === "Pod" && podGone?.(r.namespace ?? "", r.name)) return undefined;
  return logsHref({ kind: r.kind, namespace: r.namespace || undefined, name: r.name }, {
    at: e.timestamp,
    ...(e.container ? { container: e.container } : {}),
    ...(e.source === "pod-transition" ? { previous: true } : {}),
  });
}

/** An event's reason in the pieces it may wrap between: "FailedGetResourceMetric" → Failed, Get, Resource, Metric. */
export function reasonParts(reason: string): string[] {
  return reason.split(/(?<=[a-z])(?=[A-Z])/);
}

/** The most namespaces the server reads a source in one at a time (api.timelineMaxNamespaces). */
const MAX_NAMESPACES = 25;

type Read = "events" | "pods" | "both";
/** What a source brings to the timeline, and what the user needs to list for it. */
const WHAT: Record<Read, string> = { events: "timeline.read.events", pods: "timeline.read.pods", both: "timeline.read.both" };
const LISTS: Record<Read, string> = { events: "timeline.read.listEvents", pods: "timeline.read.listPods", both: "timeline.read.listBoth" };

/** What a source's sentences depend on, so events and pods read alike are said once. */
const readKey = (s: TimelineSource) => JSON.stringify([s.namespaces ?? [], s.denied ?? [], !!s.clusterDenied, s.leftOut ?? 0, s.error ?? ""]);

function readSentences(s: TimelineSource, read: Read): string[] {
  const what = t(WHAT[read]);
  const resources = t(LISTS[read]);
  const namespaces = s.namespaces ?? [];
  const denied = s.denied ?? [];
  const out: string[] = [];
  if (s.clusterDenied && namespaces.length === 0 && !s.error) out.push(t("timeline.read.nowhere", { what, resources }));
  else {
    if (s.clusterDenied && namespaces.length) out.push(t("timeline.read.onlyIn", { what, resources, namespaces: kindsText(namespaces, 3) }));
    if (denied.length) out.push(t("timeline.read.deniedIn", { what, resources, count: denied.length, namespaces: kindsText(denied, 3) }));
  }
  if (s.leftOut) out.push(t("timeline.read.leftOut", { what, count: s.leftOut, max: MAX_NAMESPACES }));
  if (s.error) out.push(t(namespaces.length ? "timeline.read.failedSome" : "timeline.read.failed", { what, error: s.error }));
  return out;
}

/**
 * What the timeline couldn't read of events and containers that stopped,
 * and where it read them when the user may not list them across the
 * cluster; "" when it read them in the namespace asked for, across the
 * cluster, or in each namespace asked for.
 */
export function sourcesText(sources: readonly TimelineSource[] | undefined): string {
  const [first, second] = sources ?? [];
  if (!first) return "";
  const alike = !!second && readKey(first) === readKey(second);
  const parts = alike ? [readSentences(first, "both")] : (sources ?? []).map((s) => readSentences(s, s.resource));
  return parts.flat().join(sentenceGap());
}

/** Whether events or containers that stopped are missing from what was asked for, so an empty list isn't "nothing happened". */
export function sourcesMissing(sources: readonly TimelineSource[] | undefined): boolean {
  return (sources ?? []).some((s) => s.clusterDenied || !s.namespaces?.length || !!s.denied?.length || !!s.leftOut || !!s.error);
}
