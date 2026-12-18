// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What uses this ConfigMap, Secret, PersistentVolumeClaim, ServiceAccount or
 * Service, so you know what an edit or a delete affects, and what is unused.
 * It reads the running pods and the pod templates of the namespace's
 * workloads, so a Deployment scaled to 0 or a CronJob between runs counts,
 * and it says what it read. A ServiceAccount's token Secret is used from
 * outside the cluster too (a kubeconfig, a CI job): it says whose token it
 * is and what the API server recorded of its use.
 */
import { useQuery } from "@tanstack/react-query";
import { memo, useMemo } from "react";
import { Link } from "react-router";

import { kubeRetry, useIngresses, usePods } from "@/hooks/kube-query";
import { t, Trans } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { apiClient, P } from "@/lib/api";
import { joinWords } from "@/lib/kinds-text";
import { TEMPLATE_KINDS, type TemplateKind, usedBy, type UsedByKind, type UsedByPod, type UsedByWorkload } from "@/lib/used-by";
import { kindToRouteSection } from "@/lib/utils";

/** Lowercase kinds in detail URLs that get the card. */
const USED_BY_KINDS: Record<string, UsedByKind> = {
  configmap: "ConfigMap",
  secret: "Secret",
  persistentvolumeclaim: "PersistentVolumeClaim",
  serviceaccount: "ServiceAccount",
  service: "Service",
};

/** Where each workload kind with a pod template is listed. */
const WORKLOAD_LISTS: Record<TemplateKind, string> = {
  Deployment: "apps/v1/deployments",
  StatefulSet: "apps/v1/statefulsets",
  DaemonSet: "apps/v1/daemonsets",
  Job: "batch/v1/jobs",
  CronJob: "batch/v1/cronjobs",
};

/** The namespace's workloads with pod templates, and the kinds that could be listed (a user may not list some). */
function useWorkloads(namespace: string, enabled: boolean) {
  return useQuery({
    queryKey: ["used-by-workloads", namespace],
    queryFn: async ({ signal }) => {
      const results = await Promise.allSettled(TEMPLATE_KINDS.map((kind) =>
        apiClient.get<{ data?: Omit<UsedByWorkload, "kind">[] }>(`/api/v1/objects/${WORKLOAD_LISTS[kind]}?namespace=${P(namespace)}`, { signal })));
      const workloads: UsedByWorkload[] = [];
      const read: TemplateKind[] = [];
      results.forEach((r, i) => {
        const kind = TEMPLATE_KINDS[i]!;
        if (r.status !== "fulfilled") return;
        read.push(kind);
        for (const w of r.value?.data ?? []) workloads.push({ ...w, kind });
      });
      return { workloads, read };
    },
    enabled,
    staleTime: 30_000,
    retry: kubeRetry,
  });
}

function detailPath(kind: string, namespace: string, name: string): string {
  const section = kindToRouteSection(kind)?.section.split("/")[0] ?? "workloads";
  return `/${section}/${kind.toLowerCase()}/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`;
}

/**
 * Whose token a Secret is, and what the API server recorded of its use:
 * the day it was last used and the day it was marked invalid for being
 * unused (LegacyServiceAccountTokenTracking, Kubernetes 1.28).
 */
function tokenOf(secret: unknown): { serviceAccount: string; lastUsed?: string; invalidSince?: string } | undefined {
  const s = secret as { type?: string; metadata?: { annotations?: Record<string, string>; labels?: Record<string, string> } } | undefined;
  const serviceAccount = s?.metadata?.annotations?.["kubernetes.io/service-account.name"];
  if (s?.type !== "kubernetes.io/service-account-token" || !serviceAccount) return undefined;
  const labels = s.metadata?.labels ?? {};
  return { serviceAccount, lastUsed: labels["kubernetes.io/legacy-token-last-used"], invalidSince: labels["kubernetes.io/legacy-token-invalid-since"] };
}

/** A token Secret's ServiceAccount, and what deleting it does. */
function TokenOf({ token, namespace }: { token: NonNullable<ReturnType<typeof tokenOf>>; namespace: string }) {
  const href = hrefFor({ kind: "ServiceAccount", apiVersion: "v1", namespace, name: token.serviceAccount });
  const name = href
    ? <Link to={href} className="font-mono text-content hover:text-accent">{token.serviceAccount}</Link>
    : <span className="font-mono text-content">{token.serviceAccount}</span>;
  return (
    <div className="space-y-1">
      <p className="text-sm text-content-secondary"><Trans k="usedBy.token.of" values={{ name }} /></p>
      {token.lastUsed && <p className="text-xs text-content-secondary">{t("usedBy.token.lastUsed", { date: token.lastUsed })}</p>}
      {token.invalidSince && <p className="text-xs text-status-warning">{t("usedBy.token.invalidSince", { date: token.invalidSince })}</p>}
      <p className="text-xs text-content-tertiary">{t("usedBy.token.deleteRevokes")}</p>
    </div>
  );
}

/** "pods, Deployments, StatefulSets and Ingresses", in the app's language. */
const kindList = (kinds: string[]) => joinWords(kinds.map((k) => t(`usedBy.checkedKinds.${k}`)));

export const UsedByCard = memo(function UsedByCard({ kind, namespace, name, resourceData }: {
  kind: string;
  namespace: string;
  name: string;
  resourceData: unknown;
}) {
  const target = USED_BY_KINDS[kind];
  const needsIngresses = target === "Secret" || target === "Service";
  const { data: pods, isLoading, isError: podsFailed } = usePods(namespace, { enabled: !!target });
  const { data: ingresses, isError: ingressesFailed } = useIngresses(namespace, { enabled: needsIngresses });
  const { data: templates, isLoading: templatesLoading } = useWorkloads(namespace, !!target);
  const selector = (resourceData as { spec?: { selector?: Record<string, string> } }).spec?.selector;

  const entries = useMemo(
    () => (target ? usedBy({ kind: target, name, namespace, selector }, (pods ?? []) as UsedByPod[], ingresses ?? [], templates?.workloads ?? []) : []),
    [target, name, namespace, selector, pods, ingresses, templates],
  );
  if (!target) return null;

  const token = target === "Secret" ? tokenOf(resourceData) : undefined;
  const loading = isLoading || templatesLoading;
  // What was read, in the order the card names it.
  const read = [...(podsFailed ? [] : ["Pod"]), ...(templates?.read ?? []), ...(needsIngresses && !ingressesFailed ? ["Ingress"] : [])];
  const workloadsRead = (templates?.read.length ?? 0) > 0;
  const empty = target === "Service"
    ? t("usedBy.noPodsSelected", { namespace })
    : workloadsRead ? t("usedBy.nothing", { namespace }) : t("usedBy.noRunningPod", { namespace });

  return (
    <div className="kg-card-flat p-4 space-y-3">
      <h2 className="kg-section-title">
        {target === "Service" ? t("usedBy.routesTo") : t("usedBy.title")}
      </h2>
      {token && <TokenOf token={token} namespace={namespace} />}
      {loading ? (
        <p className="text-xs text-content-tertiary">{t("common.loading")}</p>
      ) : entries.length === 0 ? (
        // A token is used where KubeGlass can't see; no pod using it says nothing about that.
        !token && <p className="text-xs text-content-tertiary">{empty}</p>
      ) : (
        <ul className="space-y-1.5">
          {entries.map((e) => (
            <li key={`${e.kind}/${e.name}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
              <span className="text-xs text-content-tertiary">{e.kind}</span>
              <Link to={detailPath(e.kind, e.namespace, e.name)} className="font-mono text-content hover:text-accent">{e.name}</Link>
              {e.pods > 1 && <span className="text-xs text-content-tertiary">{t("usedBy.pods", { count: e.pods })}</span>}
              {e.idle && <span className="text-xs text-content-tertiary">{t("usedBy.noPodsRunning")}</span>}
              <span className="flex flex-wrap gap-1">
                {e.via.map((v) => (
                  <span key={v} className="kg-badge bg-surface-inset text-content-secondary">{t(`usedBy.via.${v}`)}</span>
                ))}
              </span>
            </li>
          ))}
        </ul>
      )}
      {!loading && read.length > 0 && (
        <p className="text-xs text-content-tertiary">{t("usedBy.checked", { kinds: kindList(read), namespace })}</p>
      )}
    </div>
  );
});
