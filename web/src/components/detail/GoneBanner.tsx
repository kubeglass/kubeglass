// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { AlertTriangle } from "lucide-react";
import { useMemo } from "react";
import { Link, useSearchParams } from "react-router";

import { WORKLOAD_LOG_KINDS } from "@/components/logs/workload-log-kinds";
import { usePods, useReplicaSets } from "@/hooks/kube-query";
import { t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { podOwner } from "@/lib/problems";

interface OwnerRef {
  apiVersion?: string;
  kind?: string;
  name?: string;
  controller?: boolean;
}

interface Owner {
  apiVersion?: string;
  kind: string;
  name: string;
}

/** The tabs an owner's page has too, which its link keeps: Logs only for a kind with merged logs. */
function ownerTab(tab: string, kind: string): string | undefined {
  if (tab === "events" || tab === "yaml") return tab;
  return tab === "logs" && Object.values(WORKLOAD_LOG_KINDS).includes(kind) ? tab : undefined;
}

interface PodRef {
  metadata?: { name?: string; labels?: Record<string, string>; ownerReferences?: OwnerRef[]; creationTimestamp?: string; deletionTimestamp?: string };
  spec?: { containers?: { name: string }[] };
}

/** Whether pod belongs to owner: through its ReplicaSet for one, as its workload (podOwner) for the rest. */
function ownedBy(pod: PodRef, owner: Owner): boolean {
  if (owner.kind === "ReplicaSet") return !!pod.metadata?.ownerReferences?.some((o) => o.kind === "ReplicaSet" && o.name === owner.name);
  const o = podOwner(pod);
  return o.kind === owner.kind && o.name === owner.name;
}

/**
 * Says the object on the page no longer exists on the cluster, which
 * answered 404 after the page had loaded it: the page shows it as it was
 * last read. With the way back to its list and, for an object a controller
 * made, to that controller: for a pod its workload (a ReplicaSet's
 * Deployment, from the pod's pod-template-hash label or the ReplicaSet's
 * own owner), on the tab the page shows when that page has it, and the
 * workload's newest pod on the same tab.
 */
export function GoneBanner({ kind, name, namespace, owners, labels, back }: {
  kind: string;
  name: string;
  namespace: string;
  owners?: OwnerRef[];
  /** The object's labels, for a pod's pod-template-hash; without them a ReplicaSet's owner is read. */
  labels?: Record<string, string>;
  back: { label: string; path: string };
}) {
  const [searchParams] = useSearchParams();
  const tab = searchParams.get("tab") ?? "";
  const container = searchParams.get("container") ?? "";
  const ref = owners?.find((o) => o.controller) ?? owners?.[0];
  const isPod = kind === "Pod";
  const viaReplicaSet = isPod && ref?.kind === "ReplicaSet" && !!ref.name && !labels?.["pod-template-hash"];
  const { data: replicaSets } = useReplicaSets(namespace, { enabled: viaReplicaSet });

  const owner = useMemo((): Owner | undefined => {
    if (!ref?.kind || !ref.name) return undefined;
    if (isPod && labels?.["pod-template-hash"]) {
      const o = podOwner({ metadata: { name, labels, ownerReferences: owners } });
      if (o.kind !== ref.kind) return o;
    }
    if (viaReplicaSet) {
      const rs = replicaSets?.find((r) => r.metadata?.name === ref.name);
      const up = (rs?.metadata as { ownerReferences?: OwnerRef[] } | undefined)?.ownerReferences?.find((o) => o.controller);
      if (up?.kind && up.name) return { apiVersion: up.apiVersion, kind: up.kind, name: up.name };
    }
    return { apiVersion: ref.apiVersion, kind: ref.kind, name: ref.name };
  }, [ref, isPod, labels, name, owners, viaReplicaSet, replicaSets]);

  const { data: pods } = usePods(namespace, { enabled: isPod && !!owner });
  const newest = useMemo(() => {
    if (!isPod || !owner || !pods) return undefined;
    return (pods as PodRef[])
      .filter((p) => p.metadata?.name && p.metadata.name !== name && !p.metadata.deletionTimestamp && ownedBy(p, owner))
      .sort((a, b) => (b.metadata?.creationTimestamp ?? "").localeCompare(a.metadata?.creationTimestamp ?? ""))[0];
  }, [isPod, owner, pods, name]);

  const keep = ownerTab(tab, owner?.kind ?? "");
  const ownerHref = owner ? hrefFor({ apiVersion: owner.apiVersion, kind: owner.kind, namespace: namespace || undefined, name: owner.name }, keep ? { tab: keep } : undefined) : undefined;
  const newestHref = useMemo(() => {
    const podName = newest?.metadata?.name;
    const page = podName ? hrefFor({ kind: "Pod", namespace, name: podName }) : undefined;
    if (!page) return undefined;
    // Its replicas run the same containers, so the tab and the container go with it.
    const q = new URLSearchParams();
    if (tab) q.set("tab", tab);
    if (container && newest?.spec?.containers?.some((c) => c.name === container)) q.set("container", container);
    const query = q.toString();
    return query ? `${page}?${query}` : page;
  }, [newest, namespace, tab, container]);

  return (
    <div role="alert" className="flex items-start gap-3 rounded-xl border border-status-error/20 bg-status-error-muted px-4 py-3">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-error" aria-hidden />
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-sm font-medium text-content">{t("resourceDetail.gone.title", { kind, name })}</p>
        <p className="text-xs text-content-secondary">{t("resourceDetail.gone.body")}</p>
        <div className="flex flex-wrap gap-2 pt-1">
          <Link to={back.path} className="kg-btn px-2.5 py-1 text-xs">{t("resourceDetail.backTo", { list: back.label })}</Link>
          {ownerHref && owner && (
            <Link to={ownerHref} className="kg-btn px-2.5 py-1 text-xs">{t("resourceDetail.gone.openOwner", { kind: owner.kind, name: owner.name })}</Link>
          )}
          {newestHref && newest?.metadata?.name && (
            <Link to={newestHref} className="kg-btn px-2.5 py-1 text-xs">{t("resourceDetail.gone.openNewestPod", { name: newest.metadata.name })}</Link>
          )}
        </div>
      </div>
    </div>
  );
}
