// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { hasMessage, t } from "@/i18n";

import type { Summary, Tone } from "./types";

/** Text color for a tone. Healthy and neutral rows read as normal text. */
export const TONE_TEXT: Record<Tone, string> = {
  ok: "text-content",
  neutral: "text-content-secondary",
  progress: "text-status-info",
  warn: "text-status-warning",
  error: "text-status-error",
};

/** Dot color for a tone. */
export const TONE_DOT: Record<Tone, string> = {
  ok: "bg-status-success",
  neutral: "bg-content-tertiary",
  progress: "bg-status-info",
  warn: "bg-status-warning",
  error: "bg-status-error",
};

/** Higher sorts first when sorting by status. */
export const TONE_RANK: Record<Tone, number> = { error: 4, warn: 3, progress: 2, ok: 1, neutral: 0 };

/**
 * The state as shown in the Status column. Pods show kubectl's own text
 * (CrashLoopBackOff, Init:0/2); other kinds send a code, translated here
 * when there is a translation.
 */
export function stateLabel(summary: Summary | undefined): string {
  return summary?.state ? stateText(summary.state) : "";
}

/**
 * A state or phase in the words the lists use. Kubernetes's own words stay
 * as kubectl prints them in every language: a pod's STATUS (Running,
 * Pending, Completed, Error, CrashLoopBackOff, Init:0/2, any reason a
 * container gives, which no list of translations could cover, so
 * translating some would mix languages in one column), the phases of
 * claims, volumes and namespaces (Bound, Released, Active, Terminating),
 * a node's Ready and a Job's Complete. They are also the words people
 * search for and find in events and docs. KubeGlass's own summary words
 * (Available, Progressing, ShortOfReplicas, Degraded, ScaledDown, Cordoned,
 * Suspended) are translated. Everywhere a state is shown goes through this,
 * so a pod reads the same in its list, its card and the dock.
 */
export function stateText(state: string): string {
  const key = `objectState.${state}`;
  return state && hasMessage(key) ? t(key) : state;
}

/** An event's type in words: Warning and Normal translated, anything else as the API sends it. */
export function eventTypeText(type: string): string {
  if (type === "Warning") return t("common.warning");
  if (type === "Normal") return t("eventType.normal");
  return type;
}

/** A firing Alertmanager alert about the object; its state is the alert's name. */
export const ALERT_FIRING = "AlertFiring";

/** A few words naming the problem, e.g. "Crash-looping". */
export function problemLabel(summary: Summary | undefined): string {
  if (!summary?.problem) return "";
  const key = `podProblem.short.${summary.problem}`;
  return hasMessage(key) ? t(key, { resource: "", alert: summary.state ?? "" }) : summary.problem;
}

/** The problem of `count` objects, e.g. "3 pods crash-looping". */
export function problemCountLabel(summary: Summary, count: number): string {
  if (count <= 1 || !summary.problem) return problemLabel(summary);
  const key = `podProblem.count.${summary.problem}`;
  if (hasMessage(`${key}_other`)) return t(key, { count });
  return t("podProblem.affected", { problem: problemLabel(summary), count });
}

/** What the problem means and where to look. */
export function problemExplanation(summary: Summary | undefined): string {
  if (!summary?.problem) return "";
  const key = `podProblem.explain.${summary.problem}`;
  return hasMessage(key) ? t(key, { resource: "" }) : "";
}

export function needsAttention(summary: Summary | undefined): boolean {
  return summary?.tone === "error" || summary?.tone === "warn";
}
