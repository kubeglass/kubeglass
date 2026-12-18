// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo, useMemo } from "react";
import { Link } from "react-router";

import { t, Trans } from "@/i18n";
import { serviceAccountRoles } from "@/kinds/columns/access";
import { hrefFor } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import type { BoundRole } from "@/kinds/types";
import { useObjects } from "@/kinds/useObjects";
import type { ServiceAccount } from "@/types/kubernetes";

import { DrillableLink } from "./DrillableLink";
import { MetaRow } from "./shared";

const RBAC_V1 = "rbac.authorization.k8s.io/v1";

/** A binding's role, and the binding, each a link where the kind is known. */
function Binding({ b }: { b: BoundRole }) {
  const role = `${b.kind}/${b.name}`;
  const binding = b.binding.namespace ? `${b.binding.kind} ${b.binding.namespace}/${b.binding.name}` : `${b.binding.kind} ${b.binding.name}`;
  const roleHref = hrefFor({ kind: b.kind, apiVersion: RBAC_V1, namespace: b.kind === "Role" ? b.binding.namespace : undefined, name: b.name });
  const bindingHref = hrefFor({ kind: b.binding.kind, apiVersion: RBAC_V1, namespace: b.binding.namespace, name: b.binding.name });
  const link = (href: string | undefined, text: string) => (href ? <Link to={href} className="font-mono text-content-link hover:underline">{text}</Link> : <span className="font-mono">{text}</span>);
  return <li className="text-xs text-content-secondary"><Trans k="resourceList.access.via" values={{ role: link(roleHref, role), binding: link(bindingHref, binding) }} /></li>;
}

/**
 * A ServiceAccount: its token Secrets, the bindings that name it, its image
 * pull secrets and whether pods get its token. Its token Secrets are those
 * of the namespace that name it in their kubernetes.io/service-account.name
 * annotation; the secrets list on the ServiceAccount, which Kubernetes
 * stopped filling in 1.24, adds the older ones.
 */
export const ServiceAccountOverview = memo(function ServiceAccountOverview({ data, namespace }: { data: ServiceAccount; namespace?: string }) {
  const imagePullSecrets = data?.imagePullSecrets ?? [];
  const automount = data?.automountServiceAccountToken;
  const ns = namespace ?? data?.metadata?.namespace ?? "";
  const name = data?.metadata?.name ?? "";

  const reg = currentRegistry();
  const secrets = useObjects(reg.resolve("secrets"), { namespace: ns });
  // The same lists as the ServiceAccounts list's Roles column.
  const roleBindingKind = reg.resolve("rolebindings");
  const roleBindings = useObjects(roleBindingKind);
  // Someone who may read RoleBindings only in some namespaces gets those of the ServiceAccount's.
  const allUnread = !!roleBindings.error && !roleBindings.data;
  const ownRoleBindings = useObjects(allUnread && ns ? roleBindingKind : undefined, { namespace: ns });
  const ownUnread = !ns || (!!ownRoleBindings.error && !ownRoleBindings.data);
  const clusterRoleBindings = useObjects(reg.resolve("clusterrolebindings"));
  const roleBindingRows = allUnread ? ownRoleBindings.data?.rows : roleBindings.data?.rows;

  const tokens = useMemo(() => {
    const names = new Set((data?.secrets ?? []).map((s) => s.name).filter(Boolean));
    for (const r of secrets.data?.rows ?? []) {
      const o = r.obj as { type?: string; metadata: { name: string; annotations?: Record<string, string> } };
      if (o.type === "kubernetes.io/service-account-token" && o.metadata.annotations?.["kubernetes.io/service-account.name"] === name) names.add(o.metadata.name);
    }
    return [...names].sort();
  }, [data?.secrets, secrets.data?.rows, name]);
  const bindings = useMemo(
    () => serviceAccountRoles((roleBindingRows ?? []).map((r) => r.obj), (clusterRoleBindings.data?.rows ?? []).map((r) => r.obj)).get(`${ns}/${name}`) ?? [],
    [roleBindingRows, clusterRoleBindings.data?.rows, ns, name],
  );
  const bindingsLoading = roleBindings.isLoading || (allUnread && ownRoleBindings.isLoading) || clusterRoleBindings.isLoading;
  const unread = [
    allUnread && ownUnread && t("serviceAccountOverview.unreadBindings", { kind: "RoleBindings" }),
    allUnread && !ownUnread && !ownRoleBindings.isLoading && t("serviceAccountOverview.unreadOtherRoleBindings", { namespace: ns }),
    clusterRoleBindings.error && !clusterRoleBindings.data && t("serviceAccountOverview.unreadBindings", { kind: "ClusterRoleBindings" }),
  ].filter(Boolean);

  return (
    <div className="kg-card-flat p-4 space-y-4">
      <h2 className="kg-section-title">{t("serviceAccountOverview.serviceaccountInfo")}</h2>
      <dl className="space-y-2 text-sm">
        <MetaRow label={t("serviceAccountOverview.tokenSecrets")}>
          {tokens.length > 0 ? (
            <ul className="flex flex-col items-end gap-1" aria-label={t("serviceAccountOverview.tokenSecrets")}>
              {tokens.map((s) => <li key={s}><DrillableLink kind="secret" name={s} namespace={ns} /></li>)}
            </ul>
          ) : (
            <span className="text-content-tertiary">
              {secrets.isLoading ? t("common.loading") : secrets.error && !secrets.data ? t("serviceAccountOverview.unreadSecrets", { namespace: ns }) : t("serviceAccountOverview.noTokenSecrets")}
            </span>
          )}
        </MetaRow>
        <MetaRow label={t("serviceAccountOverview.imagePullSecrets")} value={String(imagePullSecrets.length)} />
        {imagePullSecrets.map((s: { name: string }, i: number) => (
          <MetaRow key={i} label={`  ${t("serviceAccountOverview.pullSecret", { value: i + 1 })}`}>
            <DrillableLink kind="secret" name={s.name ?? "-"} namespace={ns} />
          </MetaRow>
        ))}
        <MetaRow label={t("serviceAccountOverview.automountToken")} value={automount === false ? "No" : "Yes"} />
      </dl>
      <div className="space-y-1.5">
        <h3 className="text-xs font-medium text-content-secondary">{t("serviceAccountOverview.bindings")}</h3>
        {bindings.length > 0 ? (
          <ul className="space-y-1" aria-label={t("serviceAccountOverview.bindings")}>
            {bindings.map((b) => <Binding key={`${b.binding.kind}/${b.binding.namespace ?? ""}/${b.binding.name}`} b={b} />)}
          </ul>
        ) : !bindingsLoading && unread.length === 0 && (
          <p className="text-xs text-content-tertiary">{t("serviceAccountOverview.noBindings")}</p>
        )}
        {bindingsLoading && <p className="text-xs text-content-tertiary">{t("common.loading")}</p>}
        {unread.map((u) => <p key={String(u)} className="text-xs text-content-tertiary">{u}</p>)}
      </div>
    </div>
  );
});
