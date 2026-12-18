// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The fixes that change one container of a workload's pod template: more
 * memory after an OOM kill, smaller requests when no node has room, or
 * another image when the pull fails. The API server checks the change in a
 * dry run before it is saved, and the pods roll out with it. A pod no
 * workload makes gets another image itself.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { memo, useMemo, useState } from "react";

import { deploymentRevisions } from "@/components/detail/RollbackDialog";
import { GuardNotices, useGuard } from "@/components/dialogs/GuardNotices";
import { kubeToast } from "@/components/notifications/Toast";
import { ErrorReason } from "@/components/shared/ErrorReason";
import { Button, Select } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import { Input } from "@/components/ui/Input";
import { useReplicaSets } from "@/hooks/kube-query";
import { useOnChange } from "@/hooks/useOnChange";
import { t } from "@/i18n";
import { failedRequest } from "@/lib/plain-error";
import {
  type ContainerSpec,
  editableContainers,
  getWorkload,
  patchWorkload,
  setResource,
  suggestMemory,
  withContainer,
  type WorkloadRef,
} from "@/lib/workload-edit";

export type ContainerFix = "memory" | "requests" | "image";

interface Values {
  image: string;
  cpuRequest: string;
  memoryRequest: string;
  memoryLimit: string;
}

function valuesFor(fix: ContainerFix, c: ContainerSpec | undefined): Values {
  const r = c?.resources;
  const v: Values = {
    image: c?.image ?? "",
    cpuRequest: r?.requests?.cpu ?? "",
    memoryRequest: r?.requests?.memory ?? "",
    memoryLimit: r?.limits?.memory ?? "",
  };
  if (fix === "memory") {
    if (v.memoryLimit) v.memoryLimit = suggestMemory(v.memoryLimit);
    // Without a limit the node ran out of memory: asking for more puts the pod where there is some.
    else v.memoryRequest = suggestMemory(v.memoryRequest);
  }
  return v;
}

export const ContainerFixDialog = memo(function ContainerFixDialog({ fix, target, container, message, open, onClose }: {
  fix: ContainerFix;
  target: WorkloadRef;
  /** The container with the problem; the first one when unset. */
  container?: string;
  /** The cluster's message about the problem, shown as the reason. */
  message?: string;
  open: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  // A pod's own image (fixesFor offers only that on a pod): its container restarts, nothing rolls out.
  const isPod = target.kind === "Pod";
  const { data: obj, error: loadError, isLoading } = useQuery({
    queryKey: ["workload-edit", target.kind, target.namespace, target.name],
    queryFn: () => getWorkload(target),
    enabled: open,
    staleTime: 0,
    gcTime: 0,
  });
  const containers = useMemo(() => editableContainers(obj, target.kind), [obj, target.kind]);
  const [name, setName] = useState(container);
  // The container named, an app, sidecar or init one; never another in its place.
  const current = name ? containers.find((c) => c.name === name) : containers[0];
  const missing = !!obj && !!name && !current;
  // The fields start from the container as the dialog opens, or as another
  // container or fix is chosen; a refetch of the workload (pull to refresh,
  // a reconnect) leaves what was typed.
  const [values, setValues] = useState(() => (open && current ? valuesFor(fix, current) : undefined));
  useOnChange(open && current ? `${fix}\n${current.name}` : undefined, () => setValues(open && current ? valuesFor(fix, current) : undefined));

  const { data: replicaSets } = useReplicaSets(target.namespace, { enabled: open && fix === "image" && target.kind === "Deployment" });
  const earlierImages = useMemo(() => {
    if (fix !== "image" || !current) return [];
    const seen = new Set([current.image]);
    const out: { image: string; revision: number }[] = [];
    for (const r of deploymentRevisions((replicaSets ?? []) as Parameters<typeof deploymentRevisions>[0], target.name, obj?.metadata?.uid)) {
      for (const img of r.images) {
        // Images of this container: same repository, other tag.
        const repo = (s: string) => s.replace(/[:@][^/]*$/, "");
        if (!seen.has(img) && repo(img) === repo(current.image ?? "")) {
          seen.add(img);
          out.push({ image: img, revision: r.revision });
        }
      }
    }
    return out.slice(0, 4);
  }, [fix, current, replicaSets, target.name, obj?.metadata?.uid]);

  const guard = useMemo(() => (obj ? { objects: [obj] } : {}), [obj]);
  const { notices } = useGuard(guard);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; reason?: string }>();

  const apply = async () => {
    if (!obj || !current || !values) return;
    setBusy(true);
    setError(undefined);
    try {
      const edited = withContainer(obj, target.kind, current.name, (c) => {
        if (fix === "image") c.image = values.image.trim();
        if (fix === "requests") {
          setResource(c, "requests", "cpu", values.cpuRequest);
          setResource(c, "requests", "memory", values.memoryRequest);
        }
        if (fix === "memory") {
          setResource(c, "requests", "memory", values.memoryRequest);
          setResource(c, "limits", "memory", values.memoryLimit);
        }
      });
      // Only the changed container goes, as a patch.
      await patchWorkload(target, obj, edited, true);
      await patchWorkload(target, obj, edited, false);
      kubeToast.success(t(isPod ? "containerFix.image.donePod" : `containerFix.${fix}.done`, { name: target.name }));
      void queryClient.invalidateQueries({ queryKey: ["problems"] });
      onClose();
    } catch (e) {
      setError(failedRequest(e));
    } finally {
      setBusy(false);
    }
  };

  const field = (key: keyof Values, label: string, placeholder?: string) => (
    <Input
      label={label}
      value={values?.[key] ?? ""}
      placeholder={placeholder}
      spellCheck={false}
      className="font-mono"
      onChange={(e) => setValues((v) => (v ? { ...v, [key]: e.target.value } : v))}
    />
  );

  return (
    <Dialog open={open} onClose={onClose} title={t(`containerFix.${fix}.title`, { name: target.name })} description={t(`containerFix.${fix}.description`)} size="lg" busy={busy}>
      <div className="space-y-3">
        {message && <p className="break-words rounded-md bg-surface-inset px-3 py-2 font-mono text-xs text-content-secondary">{message}</p>}
        {isLoading && <Loader2 className="mx-auto size-5 animate-spin text-content-tertiary" aria-label={t("common.loading")} />}
        {loadError && <p role="alert" className="text-sm text-status-error">{loadError.message}</p>}
        {missing && <p role="alert" className="text-sm text-status-error">{t("containerFix.noContainer", { name: target.name, container: name })}</p>}
        {containers.length > 1 && !missing && (
          <label className="flex flex-col gap-1 text-sm font-medium text-content">
            {t("containerFix.container")}
            <Select
              value={current?.name ?? ""}
              onChange={setName}
              options={containers.map((c) => ({ value: c.name, label: c.role === "main" ? c.name : t(`containerFix.role.${c.role}`, { name: c.name }) }))}
              wrapperClassName="flex"
              className="w-full font-normal"
            />
          </label>
        )}
        {values && fix === "image" && (
          <>
            {field("image", t("containerFix.image.field"))}
            {earlierImages.length > 0 && (
              <div className="space-y-1">
                <p className="text-xs text-content-tertiary">{t("containerFix.image.earlier")}</p>
                <div className="flex flex-wrap gap-1.5">
                  {earlierImages.map((e) => (
                    <button key={e.image} type="button" className="kg-btn px-2 py-1 font-mono text-xs" onClick={() => setValues((v) => (v ? { ...v, image: e.image } : v))}>
                      {e.image}
                      <span className="font-sans text-content-tertiary">{t("rollback.revision", { revision: e.revision })}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
        {values && fix === "requests" && (
          <div className="grid gap-3 sm:grid-cols-2">
            {field("cpuRequest", t("containerFix.cpuRequest"), "250m")}
            {field("memoryRequest", t("containerFix.memoryRequest"), "256Mi")}
          </div>
        )}
        {values && fix === "memory" && (
          <div className="grid gap-3 sm:grid-cols-2">
            {field("memoryRequest", t("containerFix.memoryRequest"), "256Mi")}
            {field("memoryLimit", t("containerFix.memoryLimit"), "512Mi")}
          </div>
        )}
        {values && fix !== "image" && <p className="text-xs text-content-tertiary">{t("containerFix.rollsOut")}</p>}
        <GuardNotices notices={notices} />
        {error && (
          <div role="alert" className="space-y-1">
            <p className="break-words text-sm text-status-error">{error.message}</p>
            {error.reason && <ErrorReason text={error.reason} />}
          </div>
        )}
      </div>
      <Dialog.Footer>
        <Button onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
        <Button variant="primary" onClick={() => void apply()} disabled={!values || busy}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          {t(isPod ? "containerFix.image.applyPod" : `containerFix.${fix}.apply`)}
        </Button>
      </Dialog.Footer>
    </Dialog>
  );
});
