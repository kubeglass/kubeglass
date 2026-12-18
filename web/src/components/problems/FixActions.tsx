// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What to do about a problem, as buttons next to it: revert the change
 * that came before it, give an OOM-killed container more memory, ask for
 * less when no node has room, pick another image when the pull fails, roll
 * back a stuck rollout, run a failing CronJob again, sync an app that is
 * out of sync, or debug a crash-looping pod, or one whose image has no
 * shell, with a debug container. The first is the one most likely to help.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bug, Cpu, Image, MemoryStick, Play, RefreshCw, RotateCcw } from "lucide-react";
import { type ElementType, memo, useState } from "react";
import { useNavigate } from "react-router";

import { canRevert, RevertChangeButton } from "@/components/changes/RevertChangeButton";
import { RollbackDialog } from "@/components/detail/RollbackDialog";
import { confirm } from "@/components/dialogs/ConfirmDialog";
import { kubeToast } from "@/components/notifications/Toast";
import { PermissionGate, Refused } from "@/components/PermissionGate";
import { type ContainerFix, ContainerFixDialog } from "@/components/problems/ContainerFixDialog";
import { DebugContainerDialog } from "@/components/terminal/DebugContainerDialog";
import type { ChangeEntry } from "@/hooks/observability/useChanges";
import { useCanI, useCanIResult } from "@/hooks/security/useCanI";
import { useReadOnly } from "@/hooks/security/usePermissions";
import { t } from "@/i18n";
import type { Summary } from "@/kinds/types";
import { apiClient, P } from "@/lib/api";
import { toastJobStarted } from "@/lib/job-started";
import { looksShellless } from "@/lib/terminal/debug-container";
import { cn } from "@/lib/utils";
import { getWorkload, TEMPLATE_KINDS, workloadPatchCheck, type WorkloadRef } from "@/lib/workload-edit";
import type { PermissionCheck, PermissionResult } from "@/types";
import { KUBE_ACTION_MAP, kubeActionLabel, neededGrant } from "@/types/permissions";

export type Fix =
  | { type: "revert"; change: ChangeEntry }
  | { type: "container"; fix: ContainerFix; target: WorkloadRef; container?: string; message?: string }
  | { type: "rollback"; target: WorkloadRef }
  | { type: "run"; target: WorkloadRef }
  | { type: "sync"; namespace: string; name: string }
  | { type: "debug"; namespace: string; pod: string; container?: string };

/** What a problem is about: a row of the Overview, or the object of a detail page. */
export interface FixSubject {
  kind: string;
  group?: string;
  namespace?: string;
  name: string;
  summary: Summary;
  /** The workload behind a pod, or the CronJob behind a Job. */
  owner?: { kind: string; name: string };
  /** The change that came before the problem. */
  change?: ChangeEntry;
  /** A Deployment's revision, when known: from 2 on there is one to roll back to. */
  revision?: number;
  /** The pod a workload's problem is from (a problem row's from). */
  from?: { kind: string; name: string };
  /** The image of the container with the problem, when known. */
  image?: string;
}

const INSUFFICIENT = /insufficient (cpu|memory)/i;

/** Problems of a running container whose image has no shell, where a debug container is the way in. */
const DEBUG_WITHOUT_SHELL = new Set(["NotReady", "CrashLoop"]);

/** The fixes for a problem, the likeliest first. */
export function fixesFor(p: FixSubject, readOnly: boolean): Fix[] {
  if (readOnly || !p.summary.problem || !p.namespace) return [];
  const ns = p.namespace;
  const code = p.summary.problem;
  const fixes: Fix[] = [];
  if (canRevert(p.change, readOnly)) fixes.push({ type: "revert", change: p.change });

  const workload: WorkloadRef | undefined = TEMPLATE_KINDS[p.kind]
    ? { kind: p.kind, namespace: ns, name: p.name }
    : p.owner && TEMPLATE_KINDS[p.owner.kind] ? { kind: p.owner.kind, namespace: ns, name: p.owner.name } : undefined;
  const container = p.summary.container;
  const message = p.summary.message;
  // A pod nothing makes again: its images are the fields it may change itself (kubectl set image pod/…).
  const barePod = p.kind === "Pod" && !p.group && (!p.owner || p.owner.kind === "Pod");
  if (barePod && code === "ImagePull") fixes.push({ type: "container", fix: "image", target: { kind: "Pod", namespace: ns, name: p.name }, container, message });

  if (workload) {
    if (code === "OOMKilled") fixes.push({ type: "container", fix: "memory", target: workload, container, message });
    if (code === "Unschedulable" && INSUFFICIENT.test(message ?? "")) fixes.push({ type: "container", fix: "requests", target: workload, container, message });
    if (code === "ImagePull") fixes.push({ type: "container", fix: "image", target: workload, container, message });
    // A stuck rollout has a revision before it; for a failed pull, only the Deployment's own revision tells.
    const earlier = code === "RolloutStuck" || (code === "ImagePull" && (p.revision ?? 0) > 1);
    if (earlier && workload.kind === "Deployment") fixes.push({ type: "rollback", target: workload });
  }
  if (code === "CronJobFailing" && p.kind === "CronJob") fixes.push({ type: "run", target: { kind: "CronJob", namespace: ns, name: p.name } });
  if (code === "JobFailed" && p.owner?.kind === "CronJob") fixes.push({ type: "run", target: { kind: "CronJob", namespace: ns, name: p.owner.name } });
  if (code === "ArgoOutOfSync" && p.kind === "Application" && p.group === "argoproj.io") fixes.push({ type: "sync", namespace: ns, name: p.name });
  // A debug container in the pod: its network and, while the container runs, its processes and files.
  const pod = p.kind === "Pod" ? p.name : p.from?.kind === "Pod" ? p.from.name : undefined;
  if (pod && (code === "CrashLoop" || (DEBUG_WITHOUT_SHELL.has(code) && looksShellless(p.image)))) fixes.push({ type: "debug", namespace: ns, pod, container });
  return fixes.slice(0, 2);
}

const CONTAINER_ICON: Record<ContainerFix, ElementType> = { memory: MemoryStick, requests: Cpu, image: Image };

/**
 * The refusal of check, or undefined while it is allowed or not yet known.
 * It asks about the namespace and, when that refuses and the fix is to a
 * named object, about the object, as a Role can name it.
 */
function useFixRefusal(check: PermissionCheck, name?: string): PermissionResult | undefined {
  const wide = useCanIResult(check);
  const own = useCanIResult(name && wide?.allowed === false ? { ...check, name } : null);
  if (wide?.allowed !== false) return undefined;
  if (!name) return wide;
  return own?.allowed === false ? own : undefined;
}

/** A fix the API server may refuse: then not the main button, disabled, saying why, as Revert does. */
function GatedFix({ check, name, refusedLabel, primary, icon: Icon, label, onClick }: {
  check: PermissionCheck;
  name?: string;
  /** What the user may not do, for the refusal's tooltip: "roll back deployments". */
  refusedLabel: string;
  primary: boolean;
  icon: ElementType;
  label: string;
  onClick: () => void;
}) {
  const refused = useFixRefusal(check, name);
  const button = (
    <button type="button" className={cn(primary && !refused ? "kg-btn-primary" : "kg-btn", "px-2 py-1 text-xs")} onClick={(e) => { e.stopPropagation(); onClick(); }}>
      <Icon className="size-3.5" aria-hidden />
      {label}
    </button>
  );
  if (!refused) return button;
  return <Refused label={refusedLabel} reason={refused.requiredBinding || neededGrant(refused)}>{button}</Refused>;
}

/** What a fix to target's containers asks to be allowed: a patch of the workload or pod (patchWorkload). */
const workloadPatch = (target: WorkloadRef): PermissionCheck => workloadPatchCheck(target);

/** What a KubeAction asks in namespace. */
const actionCheck = (action: "deployment:rollback" | "cronjob:trigger", namespace: string): PermissionCheck => ({ ...KUBE_ACTION_MAP[action], namespace });

/** A rollback needs the Deployment's revision and labels, which a problem row doesn't carry. */
function RollbackFix({ target, onClose }: { target: WorkloadRef; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { data } = useQuery({ queryKey: ["workload-edit", target.kind, target.namespace, target.name], queryFn: () => getWorkload(target), staleTime: 0, gcTime: 0 });
  if (!data) return null;
  const revision = Number(data.metadata?.annotations?.["deployment.kubernetes.io/revision"] ?? 0) || undefined;
  return (
    <RollbackDialog
      open
      onClose={onClose}
      namespace={target.namespace}
      name={target.name}
      currentRevision={revision}
      metadata={data.metadata}
      onDone={() => void queryClient.invalidateQueries({ queryKey: ["problems"] })}
    />
  );
}

/** Runs the CronJob now; the toast names the Job it started, and Open goes to it (job-started.ts). */
async function runNow(target: WorkloadRef, open: (href: string) => void) {
  const ok = await confirm({ title: t("fix.runTitle", { name: target.name }), description: t("fix.runBody"), confirmLabel: t("fix.run"), guard: {} });
  if (!ok) return;
  try {
    const res = await apiClient.post<{ data?: { job?: string } }>(`/api/v1/namespaces/${P(target.namespace)}/cronjobs/${P(target.name)}/trigger`);
    toastJobStarted({ cronJob: target.name, namespace: target.namespace, job: res?.data?.job }, open);
  } catch (e) {
    kubeToast.apiError(t("fix.runFailed", { name: target.name }), e);
  }
}

async function sync(namespace: string, name: string) {
  const ok = await confirm({ title: t("fix.syncTitle", { name }), description: t("fix.syncBody"), confirmLabel: t("fix.sync"), guard: {} });
  if (!ok) return;
  try {
    // kind: a Flux Kustomization of the same name isn't the one to sync.
    await apiClient.post(`/api/v1/gitops/providers/apps/${P(namespace)}/${P(name)}/sync`, {}, { params: { kind: "Application" } });
    kubeToast.success(t("fix.syncDone", { name }));
  } catch (e) {
    kubeToast.apiError(t("fix.syncFailed", { name }), e);
  }
}

export const FixActions = memo(function FixActions({ subject, className, max = 2, commands = false, only }: {
  subject: FixSubject;
  className?: string;
  /** How many to offer: 1 for only the likeliest, where there is room for one button. */
  max?: number;
  /** Offer them in the command palette too, while on screen (an object's problem banner). */
  commands?: boolean;
  /** Only these kinds of fix, such as revert for a row that stands for several objects. */
  only?: readonly Fix["type"][];
}) {
  const readOnly = useReadOnly();
  const navigate = useNavigate();
  // A debug container's shell is an exec in the problem's namespace; until
  // the server answers, the fix shows.
  const canExec = useCanI({ verb: "create", resource: "pods", subresource: "exec", namespace: subject.namespace ?? "", group: "" }) !== false;
  const [open, setOpen] = useState<Fix>();
  const fixes = fixesFor(subject, readOnly).filter((f) => (f.type !== "debug" || canExec) && (!only || only.includes(f.type))).slice(0, max);
  if (fixes.length === 0) return null;

  const button = (fix: Fix, i: number) => {
    // A debug container is a way to look, not a fix: never the primary button.
    const style = cn(i === 0 && fix.type !== "debug" ? "kg-btn-primary" : "kg-btn", "px-2 py-1 text-xs");
    const draw = (Icon: ElementType, label: string, onClick: () => void) => (
      <button key={fix.type + i} type="button" className={style} onClick={(e) => { e.stopPropagation(); onClick(); }}>
        <Icon className="size-3.5" aria-hidden />
        {label}
      </button>
    );
    switch (fix.type) {
      case "revert": return <RevertChangeButton key="revert" change={fix.change} primary={i === 0} command={commands} />;
      case "container": return (
        <GatedFix
          key={fix.type + i}
          check={workloadPatch(fix.target)}
          name={fix.target.name}
          refusedLabel={t("revert.refusedChange", { object: `${fix.target.kind}/${fix.target.name}` })}
          primary={i === 0}
          icon={CONTAINER_ICON[fix.fix]}
          label={t(`containerFix.${fix.fix}.button`)}
          onClick={() => setOpen(fix)}
        />
      );
      case "rollback": return (
        <GatedFix
          key={fix.type + i}
          check={actionCheck("deployment:rollback", fix.target.namespace)}
          name={fix.target.name}
          refusedLabel={kubeActionLabel("deployment:rollback")}
          primary={i === 0}
          icon={RotateCcw}
          label={t("fix.rollBack")}
          onClick={() => setOpen(fix)}
        />
      );
      // The Job it creates has no name yet: only the namespace can allow it.
      case "run": return (
        <GatedFix
          key={fix.type + i}
          check={actionCheck("cronjob:trigger", fix.target.namespace)}
          refusedLabel={kubeActionLabel("cronjob:trigger")}
          primary={i === 0}
          icon={Play}
          label={t("fix.run")}
          onClick={() => void runNow(fix.target, (href) => void navigate(href))}
        />
      );
      // A sync patches the Argo CD Application (internal/gitops ArgoCDProvider.SyncApplication).
      case "sync": return (
        <GatedFix
          key={fix.type + i}
          check={{ verb: "patch", resource: "applications", group: "argoproj.io", namespace: fix.namespace }}
          name={fix.name}
          refusedLabel={t("revert.refusedChange", { object: `Application/${fix.name}` })}
          primary={i === 0}
          icon={RefreshCw}
          label={t("fix.sync")}
          onClick={() => void sync(fix.namespace, fix.name)}
        />
      );
      case "debug": return (
        <PermissionGate key="debug" action="pod:debug" namespace={fix.namespace} name={fix.pod}>
          {draw(Bug, t("fix.debug"), () => setOpen(fix))}
        </PermissionGate>
      );
    }
  };

  return (
    <span className={cn("contents", className)}>
      {fixes.map(button)}
      {open?.type === "container" && (
        <ContainerFixDialog fix={open.fix} target={open.target} container={open.container} message={open.message} open onClose={() => setOpen(undefined)} />
      )}
      {open?.type === "rollback" && <RollbackFix target={open.target} onClose={() => setOpen(undefined)} />}
      {open?.type === "debug" && <DebugContainerDialog open namespace={open.namespace} pod={open.pod} container={open.container} onClose={() => setOpen(undefined)} />}
    </span>
  );
});
