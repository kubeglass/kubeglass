// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Stethoscope } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useSearchParams } from "react-router";

import { ExtensionPanels } from "@/components/extensions/ExtensionPanels";
import { TroubleshootPanel } from "@/components/troubleshoot/TroubleshootPanel";
import { jobState } from "@/components/troubleshoot/workload-steps";
import { Button } from "@/components/ui";
import { usePodsReader, useResourceEvents } from "@/hooks/kube-query";
import type { UsageKind } from "@/hooks/observability/useUsageHistory";
import { useXray, type XrayNode } from "@/hooks/resources/useXray";
import { useCanI } from "@/hooks/security/useCanI";
import { t } from "@/i18n";
import { currentRegistry } from "@/kinds/registry";
import type { KindDef, KubeObject } from "@/kinds/types";
import type { Crd } from "@/lib/crd";
import { formatDateTime } from "@/lib/date-format";
import type { Hpa } from "@/lib/hpa";
import { apiKindOf, eventsUID, finalizersOf } from "@/lib/kube-objects";
import type { Pdb } from "@/lib/pdb";
import { type PodLike, podStatus } from "@/lib/pod-status";
import type { LimitRangeLike } from "@/lib/quota";
import type { LabelSelector } from "@/lib/selector";
import { cn, formatAge, pluralizeKind } from "@/lib/utils";
import type { Vpa } from "@/lib/vpa";
import type { KubeEvent } from "@/types/cluster";
import type { CronJob, DaemonSet, Deployment, Ingress,   Job,   KubeNode, NetworkPolicy, PersistentVolume,   PersistentVolumeClaim,   Pod, ReplicaSet,
Service,
StatefulSet, StorageClass,
} from "@/types/kubernetes";

import { BindingOverview, RoleOverview } from "./AccessOverview";
import { ConfigOverview } from "./ConfigOverview";
import { ContainersCard } from "./ContainersCard";
import { CrdOverview } from "./CrdOverview";
import { CronJobJobs } from "./CronJobJobs";
import { CronJobOverview } from "./CronJobOverview";
import { CustomResourceOverview } from "./CustomResourceOverview";
import { DaemonSetOverview } from "./DaemonSetOverview";
import { DeploymentOverview } from "./DeploymentOverview";
import { DrillableLink } from "./DrillableLink";
import { EndpointSliceOverview } from "./EndpointSliceOverview";
import { EndpointsOverview } from "./EndpointsOverview";
import { EventOverview } from "./EventOverview";
import { HpaOverview } from "./HpaOverview";
import { IngressClassOverview } from "./IngressClassOverview";
import { IngressOverview } from "./IngressOverview";
import { JobOverview } from "./JobOverview";
import { LimitRangeOverview } from "./LimitRangeOverview";
import { MetadataPanel } from "./MetadataPanel";
import { NamespaceOverview } from "./NamespaceOverview";
import { NetworkPolicyOverview } from "./NetworkPolicyOverview";
import { NodeHealth, NodeOverview } from "./NodeOverview";
import { PdbOverview } from "./PdbOverview";
import { PersistentVolumeOverview } from "./PersistentVolumeOverview";
import { podEnvContainers, PodEnvViewer } from "./PodEnvViewer";
import { PodNetworkPolicies } from "./PodNetworkPolicies";
import { PodsCard } from "./PodsCard";
import { PVCOverview } from "./PVCOverview";
import { QuotaOverview } from "./QuotaOverview";
import { RelatedEntitiesCard } from "./RelatedEntitiesCard";
import { ReplicaSetOverview } from "./ReplicaSetOverview";
import { ServiceAccountOverview } from "./ServiceAccountOverview";
import { ServiceEndpoints } from "./ServiceEndpoints";
import { ServiceOverview } from "./ServiceOverview";
import type { AnyKubeResource } from "./shared";
import { conditionHealthy, MetaRow } from "./shared";
import { StatefulSetOverview } from "./StatefulSetOverview";
import { StorageClassOverview } from "./StorageClassOverview";
import { UsageChart } from "./UsageChart";
import { UsedByCard } from "./UsedByCard";
import { VpaOverview } from "./VpaOverview";
/** Type guard: checks if an object has a key `k` whose value is a non-null object. */
function hasObjectField(obj: unknown, k: string): obj is Record<string, Record<string, unknown>> {
  return typeof obj === 'object' && obj !== null && k in obj && typeof (obj as Record<string, unknown>)[k] === 'object' && (obj as Record<string, unknown>)[k] !== null;
}

/** Safely extract status conditions from any K8s resource via runtime checks. */
function getConditions(resource: AnyKubeResource): Array<{ type: string; status: string }> {
  if (!hasObjectField(resource, 'status')) return [];
  const conds = (resource as unknown as Record<string, Record<string, unknown>>).status?.conditions;
  return Array.isArray(conds) ? (conds as Array<{ type: string; status: string }>) : [];
}

/** Owner reference extracted from metadata.ownerReferences. */
interface OwnerRef {
  kind: string;
  name: string;
}

/** Safely extract metadata fields from any K8s resource. */
function getMetadata(resource: AnyKubeResource): {
  uid?: string;
  creationTimestamp?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  ownerReferences?: OwnerRef[];
  deletionTimestamp?: string;
  deletionGracePeriodSeconds?: number;
  finalizers?: string[];
} {
  if (!hasObjectField(resource, 'metadata')) return {};
  const meta = (resource as unknown as Record<string, Record<string, unknown>>).metadata;
  // Extract ownerReferences safely
  const rawOwners = Array.isArray(meta?.ownerReferences) ? meta.ownerReferences as Array<Record<string, unknown>> : undefined;
  const ownerReferences = rawOwners?.map((o) => ({
    kind: typeof o.kind === 'string' ? o.kind : '',
    name: typeof o.name === 'string' ? o.name : '',
  })).filter((o) => o.kind && o.name);
  return {
    uid: typeof meta?.uid === 'string' ? meta.uid : undefined,
    creationTimestamp: typeof meta?.creationTimestamp === 'string' ? meta.creationTimestamp : undefined,
    labels: typeof meta?.labels === 'object' && meta.labels !== null ? meta.labels as Record<string, string> : undefined,
    annotations: typeof meta?.annotations === 'object' && meta.annotations !== null ? meta.annotations as Record<string, string> : undefined,
    ownerReferences: ownerReferences?.length ? ownerReferences : undefined,
    deletionTimestamp: typeof meta?.deletionTimestamp === 'string' ? meta.deletionTimestamp : undefined,
    deletionGracePeriodSeconds: typeof meta?.deletionGracePeriodSeconds === 'number' ? meta.deletionGracePeriodSeconds : undefined,
    finalizers: finalizersOf(resource),
  };
}

/** Every container of a pod has stopped: the pod finished, or each container's state is terminated. */
function containersStopped(resource: AnyKubeResource): boolean {
  const status = (resource as unknown as { status?: { phase?: string; containerStatuses?: { state?: { terminated?: unknown } }[] } }).status;
  if (status?.phase === "Succeeded" || status?.phase === "Failed") return true;
  const all = status?.containerStatuses ?? [];
  return all.length > 0 && all.every((c) => !!c.state?.terminated);
}

/** The tree without its pods, for pages whose Pods card already lists them. */
function withoutPods(node: XrayNode | null | undefined): XrayNode | null | undefined {
  if (!node) return node;
  return { ...node, children: node.children?.filter((c) => c.kind !== "Pod").map((c) => withoutPods(c)!) };
}

/** A selector with something to match: a Service's label map, or a LabelSelector with labels or expressions. */
function hasTerms(sel: LabelSelector | Record<string, string> | undefined): boolean {
  if (!sel) return false;
  if ("matchLabels" in sel || "matchExpressions" in sel) {
    const s = sel as LabelSelector;
    return Object.keys(s.matchLabels ?? {}).length + (s.matchExpressions?.length ?? 0) > 0;
  }
  return Object.keys(sel).length > 0;
}

/** Kinds whose detail page lists the pods they select or run. */
const POD_SELECTING_KINDS = new Set(["deployment", "statefulset", "daemonset", "replicaset", "job", "service", "poddisruptionbudget"]);

/** Kinds whose own card explains their conditions, so the chips below would say it twice. */
const EXPLAINS_CONDITIONS = new Set(["node", "horizontalpodautoscaler", "poddisruptionbudget", "verticalpodautoscaler", "customresourcedefinition"]);

/** Kinds with a usage chart. */
const USAGE_KINDS = new Set(["pod", "deployment", "statefulset", "daemonset", "node"]);

/** Kinds the Checks card has steps for (the rest check events only). */
const CHECKABLE_KINDS = new Set(["pod", "deployment", "service", "statefulset", "daemonset", "job", "cronjob"]);

/** Whether the object looks unwell enough to run its checks straight away. */
function looksUnwell(kind: string, data: AnyKubeResource): boolean {
  const r = data as unknown as { spec?: { replicas?: number }; status?: Record<string, number | undefined> };
  const st = r.status ?? {};
  switch (kind) {
    case "pod": return !!podStatus(data as unknown as PodLike).problem;
    case "deployment":
    case "statefulset": return (st.readyReplicas ?? 0) < (r.spec?.replicas ?? 1);
    case "daemonset": return (st.numberUnavailable ?? 0) > 0;
    // Not a Job that completed after a retry.
    case "job": { const { state } = jobState(data); return state === "failed" || state === "retrying"; }
    default: return false;
  }
}

/** The Checks card: runs at once when something looks wrong, otherwise on request. */
const ChecksCard = memo(function ChecksCard({ kind, namespace, name, resource, unwell }: {
  kind: string; namespace: string; name: string; resource: AnyKubeResource; unwell: boolean;
}) {
  // The palette's "Diagnose" opens the page with ?checks=run.
  const [searchParams] = useSearchParams();
  const [run, setRun] = useState(unwell || searchParams.get("checks") === "run");
  // The pods the page's Pods card lists, rather than listing them again.
  const readPods = usePodsReader(namespace);
  if (run) {
    return (
      <TroubleshootPanel
        resourceKind={kind}
        resourceName={name}
        namespace={namespace}
        resource={resource as unknown as Record<string, unknown>}
        readPods={readPods}
      />
    );
  }
  return (
    <section className="kg-card-flat flex flex-wrap items-center justify-between gap-3 p-4" aria-label={t("troubleshootPanel.checks")}>
      <div className="min-w-0">
        <h2 className="kg-section-title">
          <Stethoscope className="h-4 w-4" aria-hidden="true" />
          {t("troubleshootPanel.checks")}
        </h2>
        <p className="mt-1 text-xs text-content-tertiary">{t("overviewTab.checksHint")}</p>
      </div>
      <Button size="xs" onClick={() => setRun(true)}>{t("overviewTab.runChecks")}</Button>
    </section>
  );
});

/** Pod facts for the side column. */
function podDetailRows(pod: Pod, namespace: string) {
  const spec = pod.spec as Pod["spec"] & { priorityClassName?: string };
  const status = pod.status as Pod["status"] & { qosClass?: string };
  return (
    <>
      <MetaRow label={t("podOverview.podIp")} value={pod.status?.podIP ?? "-"} mono />
      <MetaRow label={t("podOverview.hostIp")} value={pod.status?.hostIP ?? "-"} mono />
      <MetaRow label={t("podOverview.serviceAccount")}>
        <DrillableLink kind="serviceaccount" name={spec?.serviceAccountName ?? "default"} namespace={namespace} />
      </MetaRow>
      <MetaRow label={t("podOverview.restartPolicy")} value={spec?.restartPolicy ?? "Always"} />
      <MetaRow label={t("podOverview.qosClass")} value={status?.qosClass ?? "-"} />
      {spec?.priorityClassName && <MetaRow label={t("podOverview.priorityClass")} value={spec.priorityClassName} />}
    </>
  );
}

/**
 * The Overview tab of a detail page. The wide column leads with what people
 * open the page for: a pod's containers, a workload's rollout and pods, what
 * is wrong (Checks) and what the object is connected to. The narrow column
 * holds one Metadata panel.
 */
export const OverviewTab = memo(function OverviewTab({ kind, resource: kindResource, group: kindGroup, namespace, name, resourceData, onChanged, onShowEvents, kindDef, listId, readOnly = false }: {
  kind: string;
  /** The object's plural resource and API group, from its kind; a custom resource's kind here is only "customresource". */
  resource?: string;
  group?: string;
  namespace: string;
  name: string;
  resourceData: AnyKubeResource;
  onChanged?: () => void;
  /** Opens the Events tab; the page's own address knows which parameter holds the tab. */
  onShowEvents: () => void;
  /** The object's kind, for the extensions file's panels. */
  kindDef?: KindDef;
  /** The object's list, which its labels open filtered. */
  listId?: string;
  /** Nothing on it can be changed: the object is gone from the cluster. */
  readOnly?: boolean;
}) {
  const metadata = { ...getMetadata(resourceData), containersStopped: kind === "pod" && containersStopped(resourceData) };
  const conditions = getConditions(resourceData);
  // Labels and annotations are editable with patch on this object.
  const resource = kindResource ?? pluralizeKind(kind);
  const apiVersion = (resourceData as { apiVersion?: string }).apiVersion ?? "";
  const group = kindGroup ?? (apiVersion.includes("/") ? apiVersion.split("/")[0]! : "");
  const ns = namespace && namespace !== "_" ? namespace : "";
  const mayPatch = useCanI(name ? { verb: "patch", resource, group, namespace: ns, name } : null) === true;
  const canPatch = mayPatch && !readOnly;
  const { data: fullTree, isPending: treePending } = useXray(resource, name, ns || undefined, group);
  const showsPods = kind === "node" || kind === "networkpolicy" || POD_SELECTING_KINDS.has(kind);
  const tree = useMemo(() => (showsPods ? withoutPods(fullTree) : fullTree), [fullTree, showsPods]);
  const unwell = looksUnwell(kind, resourceData);
  // Endpoints is no built-in kind (EndpointSlices took its place), so its page has it by its resource.
  const showsEndpoints = kind === "endpoints" || (kindResource === "endpoints" && !kindGroup);
  // A kind found by discovery, as its page knows it, or by its resource and group.
  const discoveredKind = kind === "customresource" ? kindDef ?? (kindResource ? currentRegistry().resolve(kindGroup ? `${kindResource}.${kindGroup}` : kindResource) : undefined) : undefined;
  const spec = (resourceData as unknown as { spec?: { selector?: LabelSelector | Record<string, string>; podSelector?: LabelSelector; containers?: Array<{ name: string }>; initContainers?: Array<{ name: string; restartPolicy?: string }> } }).spec;
  const policySelector = kind === "networkpolicy" ? spec?.podSelector : undefined;

  return (
    <div className="grid grid-cols-1 gap-4 @5xl:grid-cols-3">
      <div className="min-w-0 space-y-4 @5xl:col-span-2">
        {/* Kind-specific card */}
        {kind === "pod" && <ContainersCard data={resourceData as unknown as Parameters<typeof ContainersCard>[0]["data"]} />}
        {kind === "deployment" && <DeploymentOverview data={resourceData as Deployment} namespace={namespace} />}
        {kind === "service" && <ServiceOverview data={resourceData as Service} namespace={namespace} />}
        {kind === "service" && (resourceData as Service).spec?.type !== "ExternalName" && <ServiceEndpoints service={resourceData as Service} namespace={ns} />}
        {(kind === "configmap" || kind === "secret") && <ConfigOverview kind={kind} data={resourceData} readOnly={readOnly} />}
        {kind === "persistentvolumeclaim" && <PVCOverview data={resourceData as PersistentVolumeClaim} namespace={namespace} />}
        {kind === "persistentvolume" && <PersistentVolumeOverview data={resourceData as PersistentVolume} />}
        {kind === "storageclass" && <StorageClassOverview data={resourceData as StorageClass} />}
        {kind === "node" && <NodeHealth data={resourceData as KubeNode} />}
        {kind === "ingress" && <IngressOverview data={resourceData as Ingress} namespace={namespace} />}
        {kind === "statefulset" && <StatefulSetOverview data={resourceData as StatefulSet} namespace={namespace} />}
        {kind === "daemonset" && <DaemonSetOverview data={resourceData as DaemonSet} />}
        {kind === "replicaset" && <ReplicaSetOverview data={resourceData as ReplicaSet} />}
        {kind === "job" && <JobOverview data={resourceData as Job} />}
        {kind === "cronjob" && <CronJobOverview data={resourceData as CronJob} />}
        {kind === "cronjob" && <CronJobJobs cronJob={resourceData as CronJob} />}
        {kind === "networkpolicy" && <NetworkPolicyOverview data={resourceData as NetworkPolicy} namespace={namespace} />}
        {showsEndpoints && <EndpointsOverview data={resourceData} />}
        {kind === "serviceaccount" && <ServiceAccountOverview data={resourceData} namespace={namespace} />}
        {kind === "horizontalpodautoscaler" && <HpaOverview data={resourceData as unknown as Hpa} namespace={ns} />}
        {kind === "poddisruptionbudget" && <PdbOverview data={resourceData as unknown as Pdb} namespace={ns} />}
        {kind === "resourcequota" && <QuotaOverview data={resourceData as unknown as KubeObject} namespace={ns} />}
        {kind === "limitrange" && <LimitRangeOverview data={resourceData as unknown as LimitRangeLike} />}
        {kind === "verticalpodautoscaler" && <VpaOverview data={resourceData as unknown as Vpa} namespace={ns} />}
        {kind === "customresourcedefinition" && <CrdOverview data={resourceData as unknown as Crd} />}
        {(kind === "role" || kind === "clusterrole") && <RoleOverview data={resourceData as unknown as KubeObject} />}
        {(kind === "rolebinding" || kind === "clusterrolebinding") && <BindingOverview data={resourceData as unknown as KubeObject} />}
        {kind === "namespace" && <NamespaceOverview data={resourceData as unknown as KubeObject} />}
        {kind === "endpointslice" && <EndpointSliceOverview data={resourceData as unknown as KubeObject} namespace={ns} />}
        {kind === "event" && <EventOverview data={resourceData as unknown as KubeObject} />}
        {kind === "ingressclass" && <IngressClassOverview data={resourceData as unknown as KubeObject} />}
        {/* A kind found by discovery: what its kind prints, and its conditions. */}
        {kind === "customresource" && !showsEndpoints && <CustomResourceOverview kind={discoveredKind} namespace={ns} name={name} data={resourceData as unknown as KubeObject} />}

        {/* CPU and memory over time */}
        {USAGE_KINDS.has(kind) && <UsageChart kind={kind as UsageKind} namespace={ns} name={name} />}

        {/* The pods it selects, or that run on it */}
        {POD_SELECTING_KINDS.has(kind) && hasTerms(spec?.selector) && <PodsCard namespace={ns} selector={spec!.selector} />}
        {/* A policy's podSelector picks its pods; an empty one picks every pod in the namespace, as its card says. */}
        {kind === "networkpolicy" && (hasTerms(policySelector)
          ? <PodsCard namespace={ns} selector={policySelector} />
          : <PodsCard namespace={ns} every />)}
        {kind === "pod" && ns && <PodNetworkPolicies namespace={ns} labels={metadata.labels} hostNetwork={!!(resourceData as unknown as { spec?: { hostNetwork?: boolean } }).spec?.hostNetwork} />}
        {kind === "node" && <PodsCard namespace="" nodeName={name} />}
        {/* A node: its health and pods first, then where it runs and what it is. */}
        {kind === "node" && <NodeOverview data={resourceData as KubeNode} canEditTaints={canPatch} onChanged={onChanged} />}

        {CHECKABLE_KINDS.has(kind) && (
          <ChecksCard key={`${kind}/${ns}/${name}`} kind={kind} namespace={namespace} name={name} resource={resourceData} unwell={unwell} />
        )}

        {/* Cards from the extensions file */}
        {kindDef && <ExtensionPanels kind={kindDef} obj={resourceData} />}

        {/* What it is connected to, and what uses it */}
        <RelatedEntitiesCard kind={kind} namespace={namespace} resourceData={resourceData} tree={tree} treePending={treePending} />
        <UsedByCard kind={kind} namespace={ns} name={name} resourceData={resourceData} />

        {/* Conditions - clickable, navigate to Events tab for details */}
        {conditions.length > 0 && !EXPLAINS_CONDITIONS.has(kind) && !(kind === "customresource" && !showsEndpoints) && (
          <section className="kg-card-flat p-4 space-y-3" aria-label={t("overviewTab.conditions")}>
            <h2 className="kg-section-title">{t("overviewTab.conditions")}</h2>
            <div className="flex flex-wrap gap-2">
              {conditions.map((cond) => {
                // "Good" rather than literally True.
                const isTrue = conditionHealthy(cond.type, cond.status);
                return (
                  <button
                    key={cond.type}
                    type="button"
                    onClick={onShowEvents}
                    title={t("overviewTab.clickToViewEvents", { type: cond.type, status: cond.status })}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors",
                      "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus",
                      isTrue
                        ? "border-status-success-muted bg-status-success-muted text-status-success hover:border-status-success/30"
                        : "border-status-warning-muted bg-status-warning-muted text-status-warning hover:border-status-warning/30",
                    )}
                  >
                    <span className={cn("h-1.5 w-1.5 rounded-full", isTrue ? "bg-status-success" : "bg-status-warning")} aria-hidden="true" />
                    {cond.type}
                    {cond.status !== "True" && <span className="text-content-tertiary">{cond.status}</span>}
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Resolved environment variables */}
        {kind === "pod" && (spec?.containers?.length ?? 0) > 0 && ns && (
          <PodEnvViewer namespace={ns} podName={name} containers={podEnvContainers(spec!)} />
        )}

        {/* Recent Events - inline summary of latest events for this resource */}
        <RecentEventsCard name={name} namespace={namespace} apiKind={apiKindOf(resourceData)} uid={eventsUID(resourceData)} onShowEvents={onShowEvents} />
      </div>

      <aside className="min-w-0 space-y-4" aria-label={t("overviewTab.metadata")}>
        <MetadataPanel metadata={metadata} namespace={ns} name={name} resource={resource} group={group} listId={listId ?? resource} canPatch={canPatch} onChanged={onChanged}>
          {kind === "pod" && podDetailRows(resourceData as Pod, ns)}
        </MetadataPanel>
      </aside>
    </div>
  );
})

/** Maximum events to show inline on the overview tab. */
const MAX_RECENT_EVENTS = 5;

/** Compact event list for a specific resource - shown on the Overview tab. */
const RecentEventsCard = memo(function RecentEventsCard({
  name,
  namespace,
  apiKind,
  uid,
  onShowEvents,
}: {
  name: string;
  namespace: string;
  apiKind?: string;
  /** eventsUID: this object's events, not an earlier one's of its name. */
  uid?: string;
  onShowEvents: () => void;
}) {
  const { data: events } = useResourceEvents(namespace, apiKind, name, { uid });
  const recentEvents = useMemo(() => (events ?? []).slice(0, MAX_RECENT_EVENTS), [events]);

  if (recentEvents.length === 0) return null;

  const warningCount = recentEvents.filter((e: KubeEvent) => e.type === "Warning").length;

  return (
    <div className="kg-card-flat p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="kg-section-title">
          {t("overviewTab.recentEvents")}
          {warningCount > 0 && (
            <span className="ml-2 inline-flex items-center px-1.5 py-0.5 text-xs font-semibold rounded-full bg-status-warning-muted text-status-warning">
              {t("overviewTab.n.warning", { count: warningCount })}
            </span>
          )}
        </h2>
        <button
          type="button"
          onClick={onShowEvents}
          className="text-xs text-accent hover:text-accent/80 transition-colors cursor-pointer"
        >
          {t("overviewTab.viewAllEvents")}
        </button>
      </div>
      <div className="space-y-1.5">
        {recentEvents.map((evt: KubeEvent) => (
          <div
            key={evt.deduplicationKey}
            className={cn(
              "flex items-start gap-2.5 px-3 py-2 rounded-lg text-xs",
              evt.type === "Warning"
                ? "bg-status-warning-muted/50"
                : "bg-surface-inset/50",
            )}
          >
            <div
              className={cn(
                "w-1.5 h-1.5 rounded-full mt-1.5 shrink-0",
                evt.type === "Warning" ? "bg-status-warning" : "bg-status-success",
              )}
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-content-secondary">
                <span className="font-medium">{evt.reason}</span>
                <span className="text-content-tertiary">·</span>
                <span className="text-content-tertiary">
                  <time dateTime={evt.lastSeen} title={formatDateTime(evt.lastSeen, { seconds: true })}>{formatAge(evt.lastSeen)}</time>
                </span>
                {evt.count > 1 && (
                  <span className="text-content-tertiary tabular-nums">×{evt.count}</span>
                )}
              </div>
              <p className="text-content-tertiary mt-0.5 line-clamp-2">
                {evt.message}
              </p>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
});