// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The NetworkPolicies that select a pod, those whose podSelector matches
 * its labels (an empty one matches every pod in the namespace), and the
 * traffic each one isolates it for: ingress, egress or both. That none
 * selects a pod says nothing of policies of other kinds (AdminNetworkPolicy,
 * Cilium's, Calico's). Whether NetworkPolicies apply to a pod on its node's
 * network is up to the network plugin; most ignore them for such pods.
 */
import { Lock } from "lucide-react";
import { memo, useId, useMemo } from "react";
import { Link } from "react-router";

import { t } from "@/i18n";
import { objectHref } from "@/kinds/paths";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { useObjects } from "@/kinds/useObjects";
import { ApiError } from "@/lib/api";
import { type LabelSelector, selectorMatches } from "@/lib/selector";

interface Policy {
  metadata: { name: string };
  spec?: { podSelector?: LabelSelector; policyTypes?: string[]; egress?: unknown[] };
}

/** Whether the policy's podSelector picks a pod with labels; an empty one picks them all. */
function selects(policy: Policy, labels: Record<string, string> | undefined): boolean {
  const sel = policy.spec?.podSelector ?? {};
  const terms = Object.keys(sel.matchLabels ?? {}).length + (sel.matchExpressions?.length ?? 0);
  return terms === 0 || selectorMatches(sel, labels);
}

/** What the policy isolates: policyTypes, which the API server fills in (Ingress, and Egress with egress rules). */
function isolates(policy: Policy): string {
  const types = policy.spec?.policyTypes ?? (policy.spec?.egress ? ["Ingress", "Egress"] : ["Ingress"]);
  const ingress = types.includes("Ingress");
  const egress = types.includes("Egress");
  return ingress && egress ? t("podPolicies.both") : egress ? t("podPolicies.egress") : t("podPolicies.ingress");
}

export const PodNetworkPolicies = memo(function PodNetworkPolicies({ namespace, labels, hostNetwork = false }: {
  namespace: string;
  labels?: Record<string, string>;
  /** The pod uses its node's network (spec.hostNetwork). */
  hostNetwork?: boolean;
}) {
  const id = useId();
  const kind = useKindRegistry().resolve("networkpolicies");
  const { data, error } = useObjects(kind, { namespace });
  const selecting = useMemo(
    () => (data?.rows ?? []).map((r) => r.obj as unknown as Policy).filter((p) => selects(p, labels)).sort((a, b) => a.metadata.name.localeCompare(b.metadata.name)),
    [data, labels],
  );

  let body;
  if (!data && error) {
    body = <p className="text-xs text-content-tertiary">{error instanceof ApiError && error.status === 403 ? t("podPolicies.forbidden", { namespace }) : t("podPolicies.failed")}</p>;
  } else if (!data) {
    body = <div className="kg-skeleton h-6 w-full" aria-hidden />;
  } else if (selecting.length === 0) {
    body = <p className="text-xs text-content-tertiary">{t("podPolicies.none")}</p>;
  } else {
    body = (
      <ul>
        {selecting.map((p) => (
          <li key={p.metadata.name} className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
            {kind ? <Link to={objectHref(kind, namespace, p.metadata.name)} className="inline-flex min-h-6 items-center font-mono text-content-link hover:underline">{p.metadata.name}</Link> : <span className="font-mono">{p.metadata.name}</span>}
            <span className="text-content-secondary">{isolates(p)}</span>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section className="kg-card-flat space-y-2 p-4" aria-labelledby={id} aria-busy={!data && !error}>
      <h2 id={id} className="kg-section-title">
        <Lock className="h-4 w-4" aria-hidden />
        {t("podPolicies.title")}
      </h2>
      {hostNetwork && <p className="text-xs text-content-tertiary">{t("podPolicies.hostNetwork")}</p>}
      {body}
    </section>
  );
});
