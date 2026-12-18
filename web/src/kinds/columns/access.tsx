// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Columns for ServiceAccounts, Roles, RoleBindings, ClusterRoles and ClusterRoleBindings. */
import { Fragment, useMemo } from "react";
import { Link } from "react-router";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";

import { hrefFor } from "../paths";
import { currentRegistry } from "../registry";
import type { BoundRole, KindExtras, KubeObject, Row } from "../types";
import { useObjects } from "../useObjects";
import { Clipped } from "./config";
import { col, type Column, get, Muted, ObjectLink, useListData, useRowHref } from "./helpers";

const h = (key: string) => () => t(`resourceList.col.${key}`);

const RBAC_V1 = "rbac.authorization.k8s.io/v1";

export interface PolicyRule {
  apiGroups?: string[];
  resources?: string[];
  verbs?: string[];
  resourceNames?: string[];
  nonResourceURLs?: string[];
}

export interface Subject {
  kind: string;
  name: string;
  namespace?: string;
}

interface RoleRef {
  kind: string;
  name: string;
}

export const rulesOf = (obj: KubeObject) => (get(obj, "rules") as PolicyRule[] | undefined) ?? [];
export const subjectsOf = (obj: KubeObject) => (get(obj, "subjects") as Subject[] | undefined) ?? [];
export const roleRefOf = (obj: KubeObject) => (get(obj, "roleRef") as RoleRef | undefined) ?? { kind: "", name: "" };

/** Wildcards first, then the rest in the order the rules list them. */
function uniqueWildFirst(xs: string[]): string[] {
  const set = [...new Set(xs)];
  return set.includes("*") ? ["*", ...set.filter((x) => x !== "*")] : set;
}

interface RuleSummary {
  /** Resources and non-resource URLs the rules name. */
  resources: string[];
  verbs: string[];
  /** Some rule allows every verb on every resource in every API group. */
  everything: boolean;
}

export function ruleSummary(rules: PolicyRule[]): RuleSummary {
  return {
    resources: uniqueWildFirst(rules.flatMap((r) => [...(r.resources ?? []), ...(r.nonResourceURLs ?? [])])),
    verbs: uniqueWildFirst(rules.flatMap((r) => r.verbs ?? [])),
    everything: rules.some((r) => !!r.verbs?.includes("*") && !!r.resources?.includes("*") && !!r.apiGroups?.includes("*")),
  };
}

/** "ServiceAccount:kube-system/coredns", "User:alice", "Group:system:masters". */
export function subjectText(s: Subject, bindingNamespace?: string): string {
  if (s.kind === "ServiceAccount") return `ServiceAccount:${s.namespace || bindingNamespace || ""}/${s.name}`;
  return `${s.kind}:${s.name}`;
}

export const isClusterAdmin = (kind: string, name: string) => kind === "ClusterRole" && name === "cluster-admin";

/** A link to a Role or ClusterRole; cluster-admin stands out. */
function RoleLink({ kind, name, namespace, label, title }: { kind: string; name: string; namespace?: string; label: string; title?: string }) {
  const admin = isClusterAdmin(kind, name);
  const href = useRowHref(hrefFor({ kind, apiVersion: RBAC_V1, namespace: kind === "Role" ? namespace : undefined, name }));
  const cls = cn("font-mono text-xs", admin ? "text-status-warning" : "text-content-link");
  const tip = [title, admin ? t("resourceList.access.clusterAdmin") : ""].filter(Boolean).join("\n") || undefined;
  if (!href) return <span className={cls} title={tip}>{label}</span>;
  return <Link to={href} className={cn("kg-list-above hover:underline", cls)} title={tip}>{label}</Link>;
}

function RulesCount({ obj }: { obj: KubeObject }) {
  const n = rulesOf(obj).length;
  return <span className={cn("tabular-nums", n === 0 ? "text-content-tertiary" : "text-content-secondary")}>{n}</span>;
}

function Resources({ obj }: { obj: KubeObject }) {
  const s = ruleSummary(rulesOf(obj));
  if (s.everything) return <span className="block truncate text-status-warning" title={t("resourceList.access.everythingHint")}>{t("resourceList.access.everything")}</span>;
  return <Clipped text={s.resources.join(", ")} className="font-mono text-xs text-content-secondary" />;
}

function roleColumns(): Column[] {
  return [
    col({ id: "rules", priority: 2, header: h("rules"), width: "4rem", align: "end", sort: (r) => rulesOf(r.obj).length, cell: (r) => <RulesCount obj={r.obj} /> }),
    col({
      id: "resources", priority: 3, header: h("resources"), width: "minmax(10rem, 2.2fr)",
      sort: (r) => (ruleSummary(rulesOf(r.obj)).everything ? "*" : ruleSummary(rulesOf(r.obj)).resources.join(", ")),
      cell: (r) => <Resources obj={r.obj} />,
    }),
    col({
      id: "verbs", priority: 3, header: h("verbs"), width: "minmax(8rem, 1.2fr)",
      text: (r) => ruleSummary(rulesOf(r.obj)).verbs.join(", "),
      cell: (r) => <Clipped text={ruleSummary(rulesOf(r.obj)).verbs.join(", ")} className="font-mono text-xs text-content-secondary" />,
    }),
  ];
}

const roles = roleColumns();

const clusterroles: Column[] = [
  ...roleColumns(),
  col({
    id: "aggregated", header: h("aggregated"), width: "6rem", wide: true,
    sort: (r) => (get(r.obj, "aggregationRule") ? 1 : 0),
    text: (r) => (get(r.obj, "aggregationRule") ? t("resourceList.yes") : ""),
    cell: (r) => (get(r.obj, "aggregationRule") ? <span className="text-content-secondary">{t("resourceList.yes")}</span> : <Muted />),
  }),
];

function Subjects({ row }: { row: Row }) {
  const ns = row.obj.metadata.namespace;
  const subjects = subjectsOf(row.obj);
  if (subjects.length === 0) return <Muted />;
  return (
    <span className="block truncate font-mono text-xs text-content-secondary" title={subjects.map((s) => subjectText(s, ns)).join("\n")}>
      {subjects.map((s, i) => (
        <Fragment key={`${subjectText(s, ns)}-${i}`}>
          {i > 0 && ", "}
          {s.kind === "ServiceAccount"
            ? <ObjectLink kind="ServiceAccount" apiVersion="v1" namespace={s.namespace || ns} name={s.name}>{subjectText(s, ns)}</ObjectLink>
            : subjectText(s, ns)}
        </Fragment>
      ))}
    </span>
  );
}

/**
 * The binding's role. A RoleBinding may name a Role or a ClusterRole, so
 * the kind is part of the text; a ClusterRoleBinding always names a
 * ClusterRole, so the name is enough.
 */
const roleRefText = (obj: KubeObject, withKind: boolean) => (withKind ? `${roleRefOf(obj).kind}/${roleRefOf(obj).name}` : roleRefOf(obj).name);

function bindingColumns(withKind: boolean): Column[] {
  return [
    col({
      id: "role", priority: 2, header: h("role"), width: "minmax(12rem, 2fr)",
      sort: (r) => roleRefText(r.obj, withKind),
      cell: (r) => {
        const ref = roleRefOf(r.obj);
        return <span className="block truncate"><RoleLink kind={ref.kind} name={ref.name} namespace={r.obj.metadata.namespace} label={roleRefText(r.obj, withKind)} title={`${ref.kind}/${ref.name}`} /></span>;
      },
    }),
    col({
      id: "subjects", priority: 2, header: h("subjects"), width: "minmax(12rem, 2.4fr)",
      text: (r) => subjectsOf(r.obj).map((s) => subjectText(s, r.obj.metadata.namespace)).join(" "),
      cell: (r) => <Subjects row={r} />,
    }),
  ];
}

/**
 * The roles each ServiceAccount gets from bindings that name it as a
 * subject, keyed by "namespace/name". Bindings to groups such as
 * system:serviceaccounts aren't counted.
 */
export function serviceAccountRoles(roleBindings: KubeObject[], clusterRoleBindings: KubeObject[]): Map<string, BoundRole[]> {
  const out = new Map<string, BoundRole[]>();
  const add = (b: KubeObject, kind: BoundRole["binding"]["kind"]) => {
    const ref = roleRefOf(b);
    if (ref.kind !== "Role" && ref.kind !== "ClusterRole") return;
    const ns = b.metadata.namespace;
    for (const s of subjectsOf(b)) {
      if (s.kind !== "ServiceAccount") continue;
      const key = `${s.namespace || ns || ""}/${s.name}`;
      const list = out.get(key) ?? [];
      list.push({ kind: ref.kind, name: ref.name, binding: { kind, name: b.metadata.name, namespace: ns } });
      out.set(key, list);
    }
  };
  for (const b of roleBindings) add(b, "RoleBinding");
  for (const b of clusterRoleBindings) add(b, "ClusterRoleBinding");
  return out;
}

/**
 * Every RoleBinding and ClusterRoleBinding, turned into roles per
 * ServiceAccount. The lists are the same live cache entries the binding
 * lists use, so opening those afterward costs nothing.
 */
export function useServiceAccountRoles(enabled: boolean): Map<string, BoundRole[]> | undefined {
  const reg = currentRegistry();
  const rb = useObjects(enabled ? reg.resolve("rolebindings") : undefined);
  const crb = useObjects(enabled ? reg.resolve("clusterrolebindings") : undefined);
  const rbRows = rb.data?.rows;
  const crbRows = crb.data?.rows;
  return useMemo(() => {
    if (!enabled || (!rbRows && !crbRows)) return undefined;
    return serviceAccountRoles((rbRows ?? []).map((r) => r.obj), (crbRows ?? []).map((r) => r.obj));
  }, [enabled, rbRows, crbRows]);
}

const saKey = (r: Row) => `${r.obj.metadata.namespace ?? ""}/${r.obj.metadata.name}`;

function boundRoleText(b: BoundRole): string {
  const binding = b.binding.namespace ? `${b.binding.kind} ${b.binding.namespace}/${b.binding.name}` : `${b.binding.kind} ${b.binding.name}`;
  return t("resourceList.access.via", { role: `${b.kind}/${b.name}`, binding });
}

function BoundRoles({ row }: { row: Row }) {
  const { serviceAccountRoles: all } = useListData();
  const list = all?.get(saKey(row)) ?? [];
  if (list.length === 0) return <Muted />;
  return (
    <span className="block truncate font-mono text-xs" title={list.map(boundRoleText).join("\n")}>
      {list.map((b, i) => (
        <Fragment key={`${b.binding.kind}/${b.binding.namespace ?? ""}/${b.binding.name}/${i}`}>
          {i > 0 && <span className="text-content-tertiary">, </span>}
          <RoleLink kind={b.kind} name={b.name} namespace={b.binding.namespace} label={b.name} />
        </Fragment>
      ))}
    </span>
  );
}

const serviceaccounts: Column[] = [
  col({
    id: "roles", priority: 2, header: h("roles"), width: "minmax(12rem, 2.5fr)",
    sort: (r, d) => d.serviceAccountRoles?.get(saKey(r))?.length ?? 0,
    text: (r, d) => (d.serviceAccountRoles?.get(saKey(r)) ?? []).map((b) => b.name).join(" "),
    cell: (r) => <BoundRoles row={r} />,
  }),
  col({
    id: "imagePullSecrets", header: h("imagePullSecrets"), width: "minmax(8rem, 1fr)", wide: true,
    text: (r) => ((get(r.obj, "imagePullSecrets") as { name?: string }[] | undefined) ?? []).map((s) => s.name ?? "").join(", "),
    cell: (r) => <Clipped text={((get(r.obj, "imagePullSecrets") as { name?: string }[] | undefined) ?? []).map((s) => s.name ?? "").join(", ")} className="font-mono text-xs text-content-secondary" />,
  }),
  col({
    id: "tokenSecrets", header: h("tokenSecrets"), width: "6.5rem", align: "end", wide: true,
    sort: (r) => (get(r.obj, "secrets") as unknown[] | undefined)?.length ?? 0,
    cell: (r) => {
      const n = (get(r.obj, "secrets") as unknown[] | undefined)?.length ?? 0;
      return <span className={cn("tabular-nums", n === 0 ? "text-content-tertiary" : "text-content-secondary")}>{n}</span>;
    },
  }),
  col({
    id: "automount", header: h("automount"), width: "7rem", wide: true,
    sort: (r) => (get(r.obj, "automountServiceAccountToken") === false ? 0 : 1),
    text: (r) => (get(r.obj, "automountServiceAccountToken") === false ? t("resourceList.no") : t("resourceList.yes")),
    cell: (r) => (get(r.obj, "automountServiceAccountToken") === false
      ? <span>{t("resourceList.no")}</span>
      : <span className="text-content-tertiary">{t("resourceList.yes")}</span>),
  }),
];

export const ACCESS_EXTRAS: Record<string, KindExtras> = {
  serviceaccounts: { columns: serviceaccounts },
  roles: { columns: roles },
  rolebindings: { columns: bindingColumns(true) },
  clusterroles: { columns: clusterroles },
  clusterrolebindings: { columns: bindingColumns(false) },
};
