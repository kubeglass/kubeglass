// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Changed fields in words: "Image of app", "Replicas", "Restarted". Paths
 * come from internal/changes, which names list items by name:
 * spec.template.spec.containers[app].image.
 */
import type { ChangeEntry, FieldChange } from "@/hooks/observability/useChanges";
import { t } from "@/i18n";
import { formatDateTime } from "@/lib/date-format";
import { truncateMiddle } from "@/lib/utils";

/** The kind a Helm release's changes are told as (internal/changes.HelmKind). */
export const HELM_RELEASE_KIND = "HelmRelease";

interface FieldText {
  /** What changed, in words. */
  label: string;
  /** Empty when there was nothing before (added). */
  from: string;
  /** Empty when nothing is left (removed). */
  to: string;
  /** The value isn't shown: a Secret's, or one too long to keep. */
  hidden: boolean;
}

const RESTARTED = /^spec(\.jobTemplate\.spec)?\.template\.metadata\.annotations\[kubectl\.kubernetes\.io\/restartedAt\]$/;
const CONTAINER = /^spec\.(?:jobTemplate\.spec\.)?template\.spec\.(?:initContainers|containers)\[([^\]]+)\]\.(.+)$/;

/** A field's path in words, falling back to the path itself. */
export function fieldLabel(path: string, kind: string): string {
  if (path === "spec.replicas") return t("changes.field.replicas");
  if (path === "spec.suspend") return t("changes.field.suspend");
  if (path === "spec.schedule") return t("changes.field.schedule");
  if (RESTARTED.test(path)) return t("changes.field.restarted");
  const c = CONTAINER.exec(path);
  if (c) {
    const [, container, rest] = c as unknown as [string, string, string];
    if (rest === "image") return t("changes.field.image", { container });
    const env = /^env\[([^\]]+)\]/.exec(rest);
    if (env) return t("changes.field.env", { name: env[1], container });
    const res = /^resources\.(limits|requests)\.(cpu|memory)$/.exec(rest);
    if (res) return t(`changes.field.${res[1]}.${res[2]}`, { container });
    return t("changes.field.container", { field: rest, container });
  }
  const label = /^metadata\.labels\[(.+)\]$/.exec(path);
  if (label) return t("changes.field.label", { name: label[1] });
  const annotation = /^metadata\.annotations\[(.+)\]$/.exec(path);
  if (annotation) return t("changes.field.annotation", { name: annotation[1] });
  const data = /^(?:data|stringData|binaryData)(?:\.|\[)([^\]]+)\]?$/.exec(path);
  if (data) return kind === "Secret" ? t("changes.field.secretKey", { name: data[1] }) : t("changes.field.key", { name: data[1] });
  if (kind === HELM_RELEASE_KIND) {
    // A release's chart, and the values given to it (values.image.tag).
    if (path === "chart") return t("changes.field.chart");
    if (path.startsWith("values.")) return t("changes.field.value", { name: path.slice("values.".length) });
    if (path.startsWith("values[")) return t("changes.field.value", { name: path.slice("values".length) });
  }
  return path;
}

export function fieldText(f: FieldChange, kind: string): FieldText {
  const hidden = f.old === undefined && f.new === undefined;
  // A restart's value is when it was asked for, in RFC 3339: said as a date and time.
  const value = RESTARTED.test(f.path) ? (v: string) => formatDateTime(v, { seconds: true }) || v : (v: string) => v;
  return { label: fieldLabel(f.path, kind), from: value(f.old ?? ""), to: value(f.new ?? ""), hidden };
}

const helm = (c: Pick<ChangeEntry, "kind">) => c.kind === HELM_RELEASE_KIND;

/** "Rolled back", or what the change did as ActionPill says it: Created, Changed, Deleted; Installed, Upgraded, Uninstalled for a Helm release. */
export function actionLabel(c: Pick<ChangeEntry, "action" | "kind" | "rollbackTo">): string {
  if (!helm(c)) return t(`changes.action.${c.action}`);
  return c.action === "updated" && c.rollbackTo ? t("changes.helmAction.rolledBack") : t(`changes.helmAction.${c.action}`);
}

/** "Rolled back to revision 1" for a Helm rollback, or undefined. */
function rollbackText(c: Pick<ChangeEntry, "action" | "kind" | "rollbackTo">): string | undefined {
  return helm(c) && c.action === "updated" && c.rollbackTo ? t("changes.rolledBackTo", { revision: c.rollbackTo }) : undefined;
}

/**
 * What a change with no fields to show did: created or deleted (installed
 * or uninstalled, for a Helm release), or an update whose fields the
 * cluster's records don't keep.
 */
export function noFieldsText(c: Pick<ChangeEntry, "action" | "kind" | "fieldsUnknown" | "rollbackTo">): string {
  if (c.action !== "updated") return helm(c) ? t(`changes.helmAction.${c.action}`) : t(c.action === "created" ? "changes.created" : "changes.deleted");
  const rollback = rollbackText(c);
  if (rollback) return rollback;
  return helm(c) && !c.fieldsUnknown ? t("changes.helmSame") : t("changes.fieldsUnknown");
}

/** "podinfo 6.5.0 → 6.7.0" for a Helm chart, from Helm's names (podinfo-6.5.0); undefined when the chart itself changed. */
function chartMove(from: string, to: string): string | undefined {
  const split = (chart: string) => /^(.*)-(v?\d.*)$/.exec(chart);
  const a = split(from);
  const b = split(to);
  return a && b && a[1] === b[1] ? `${a[1]} ${a[2]} → ${b[2]}` : undefined;
}

/**
 * A one-line summary of a change: its first field or two, or what happened.
 * With maxValue, each old and new value longer than that is cut in the
 * middle, so in a short list's two lines the arrow and the new value show.
 */
export function changeSummary(c: ChangeEntry, maxValue?: number): string {
  const fields = c.fields ?? [];
  if (c.action !== "updated" || fields.length === 0) return noFieldsText(c);
  const cut = (v: string) => (maxValue ? truncateMiddle(v, maxValue) : v);
  const parts = fields.slice(0, 2).map((f) => {
    const full = fieldText(f, c.kind);
    const ft = { ...full, from: cut(full.from), to: cut(full.to) };
    if (RESTARTED.test(f.path)) return ft.label;
    if (ft.hidden) return t("changes.changedValue", { what: ft.label });
    if (!ft.from) return t("changes.addedValue", { what: ft.label, to: ft.to });
    if (!ft.to) return t("changes.removedValue", { what: ft.label });
    const chart = helm(c) && f.path === "chart" ? chartMove(full.from, full.to) : undefined;
    return chart ? `${ft.label}: ${chart}` : `${ft.label}: ${ft.from} → ${ft.to}`;
  });
  const more = fields.length - parts.length + (c.truncated ? 1 : 0);
  const changed = more > 0 ? `${parts.join("; ")} ${t("changes.more", { count: more })}` : parts.join("; ");
  // A rollback says so first; what it put back follows.
  const rollback = rollbackText(c);
  return rollback ? `${rollback}; ${changed}` : changed;
}

/** A change's date and time, in the user's 12- or 24-hour setting. */
export function formatWhen(iso: string, hour12: boolean): string {
  return formatDateTime(iso, { seconds: true, hour12 });
}
