// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Sets the images of a workload's containers, as kubectl set image does:
 * the object is read, the images changed, and only that change is checked
 * in a dry run and saved, as a patch. On a pod it sets the pod's own
 * images; the kubelet restarts each container whose image changed. Init
 * containers that have run are left out: they don't run again.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { memo, useMemo, useState } from "react";

import { GuardNotices, useGuard } from "@/components/dialogs/GuardNotices";
import { kubeToast } from "@/components/notifications/Toast";
import { ErrorReason } from "@/components/shared/ErrorReason";
import { Button } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import { Input } from "@/components/ui/Input";
import { t } from "@/i18n";
import type { KindDef, Row } from "@/kinds/types";
import { failedRequest } from "@/lib/plain-error";
import { podOwner } from "@/lib/problems";
import { editableContainers, getWorkload, patchWorkload, withContainer, type WorkloadRef } from "@/lib/workload-edit";

export const SetImageDialog = memo(function SetImageDialog({ kind, row, onClose }: { kind: KindDef; row: Row; onClose: () => void }) {
  const queryClient = useQueryClient();
  const target: WorkloadRef = useMemo(() => ({ kind: kind.kind, namespace: row.obj.metadata.namespace ?? "", name: row.obj.metadata.name, cluster: row.cluster }), [kind.kind, row]);
  const { data: obj, error: loadError, isLoading } = useQuery({
    queryKey: ["workload-edit", target.kind, target.namespace, target.name, target.cluster],
    queryFn: () => getWorkload(target),
    staleTime: 0,
    gcTime: 0,
  });
  const containers = useMemo(() => editableContainers(obj, target.kind), [obj, target.kind]);
  // Edited images by container; the rest keep theirs.
  const [images, setImages] = useState<Record<string, string>>({});
  const changed = containers.filter((c) => images[c.name] !== undefined && images[c.name]!.trim() !== (c.image ?? ""));
  const isPod = target.kind === "Pod";
  // A pod its controller made: the next one it makes has the template's
  // images, so the place to keep one is the workload (a ReplicaSet's
  // Deployment). A static pod's is the file its node runs it from.
  const maker = isPod ? podOwner(row.obj) : undefined;
  const guard = useMemo(() => ({ ...(obj ? { objects: [obj] } : {}), clusters: row.cluster ? [row.cluster] : undefined }), [obj, row.cluster]);
  const { notices } = useGuard(guard);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; reason?: string }>();

  const apply = async () => {
    if (!obj || changed.length === 0) return;
    setBusy(true);
    setError(undefined);
    try {
      let edited = obj;
      for (const c of changed) edited = withContainer(edited, target.kind, c.name, (x) => { x.image = images[c.name]!.trim(); });
      // Only the changed images go, so the rollout's status writes since don't matter.
      await patchWorkload(target, obj, edited, true);
      await patchWorkload(target, obj, edited, false);
      kubeToast.success(t(isPod ? "resourceList.setImage.donePod" : "resourceList.setImage.done", { name: target.name }));
      void queryClient.invalidateQueries({ queryKey: ["objects", kind.group, kind.resource] });
      onClose();
    } catch (e) {
      setError(failedRequest(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={onClose} title={t("resourceList.setImage.title", { name: target.name })} description={t(isPod ? "resourceList.setImage.descriptionPod" : "resourceList.setImage.description")} size="lg" busy={busy}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void apply(); }}>
        {isLoading && <Loader2 className="mx-auto size-5 animate-spin text-content-tertiary" aria-label={t("common.loading")} />}
        {loadError && <p role="alert" className="text-sm text-status-error">{loadError.message}</p>}
        {containers.map((c, i) => (
          <Input
            key={c.name}
            label={t(c.role === "sidecar" ? "resourceList.setImage.sidecar" : c.role === "init" ? "resourceList.setImage.init" : "resourceList.setImage.container", { name: c.name })}
            value={images[c.name] ?? c.image ?? ""}
            onChange={(e) => setImages((m) => ({ ...m, [c.name]: e.target.value }))}
            spellCheck={false}
            autoComplete="off"
            // eslint-disable-next-line jsx-a11y/no-autofocus -- the first image is what the dialog is for
            autoFocus={i === 0}
            className="font-mono"
          />
        ))}
        {containers.length > 0 && <p className="text-xs text-content-tertiary">{t(isPod ? "resourceList.setImage.restartsPod" : "resourceList.setImage.rollsOut")}</p>}
        {maker && maker.kind === "Node" && <p className="text-xs text-status-warning">{t("resourceList.setImage.podStatic", { node: maker.name })}</p>}
        {maker && maker.kind === "Job" && <p className="text-xs text-status-warning">{t("resourceList.setImage.podOfJob", { job: maker.name })}</p>}
        {maker && maker.kind !== "Pod" && maker.kind !== "Node" && maker.kind !== "Job" && <p className="text-xs text-status-warning">{t("resourceList.setImage.podOwned", { owner: `${maker.kind} ${maker.name}` })}</p>}
        <GuardNotices notices={notices} />
        {error && (
          <div role="alert" className="space-y-1">
            <p className="break-words text-sm text-status-error">{error.message}</p>
            {error.reason && <ErrorReason text={error.reason} />}
          </div>
        )}
        <Dialog.Footer>
          <Button type="button" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
          <Button type="submit" variant="primary" disabled={changed.length === 0 || busy}>
            {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            {t(isPod ? "resourceList.setImage.submitPod" : "resourceList.setImage.submit")}
          </Button>
        </Dialog.Footer>
      </form>
    </Dialog>
  );
});
