// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Pick the revision a Deployment rolls back to, as kubectl rollout undo
 * --to-revision does. Revisions are the Deployment's ReplicaSets; the dialog
 * shows how the chosen one's pod template differs from the current one, so
 * revisions that run the same image can be told apart.
 */
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { memo, useMemo, useState } from "react";

import { ChangeFields } from "@/components/changes/ChangeFields";
import { GuardNotices, useGuard } from "@/components/dialogs/GuardNotices";
import { kubeToast } from "@/components/notifications/Toast";
import { AgeText } from "@/components/shared/AgeText";
import { Button } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import { useReplicaSets } from "@/hooks/kube-query";
import { revisionAge, useRevisionTimes } from "@/hooks/observability/useRevisionTimes";
import { useOnChange } from "@/hooks/useOnChange";
import { t } from "@/i18n";
import { apiClient, P } from "@/lib/api";
import type { GuardMeta } from "@/lib/change-guard";
import { templateChanges } from "@/lib/template-diff";
import { cn } from "@/lib/utils";

const REVISION = "deployment.kubernetes.io/revision";
const CHANGE_CAUSE = "kubernetes.io/change-cause";

interface ReplicaSetLike {
  metadata?: {
    name?: string;
    creationTimestamp?: string;
    annotations?: Record<string, string>;
    ownerReferences?: { kind?: string; name?: string; uid?: string }[];
  };
  spec?: { template?: PodTemplate };
}

interface PodTemplate {
  metadata?: { labels?: Record<string, string>; annotations?: Record<string, string> };
  spec?: { containers?: { name?: string; image?: string }[] };
}

interface Revision {
  revision: number;
  replicaSet: string;
  created?: string;
  images: string[];
  changeCause?: string;
  template?: PodTemplate;
}

/**
 * The Deployment's revisions, newest first: its ReplicaSets, by its uid
 * when known, so a Deployment of that name in another namespace or one
 * deleted before never lends it theirs.
 */
export function deploymentRevisions(replicaSets: readonly ReplicaSetLike[], deployment: string, uid?: string): Revision[] {
  return replicaSets
    .filter((rs) => rs.metadata?.ownerReferences?.some((o) => o.kind === "Deployment" && (uid ? o.uid === uid : o.name === deployment)))
    .map((rs) => ({
      revision: Number(rs.metadata?.annotations?.[REVISION] ?? 0),
      replicaSet: rs.metadata?.name ?? "",
      created: rs.metadata?.creationTimestamp,
      images: (rs.spec?.template?.spec?.containers ?? []).map((c) => c.image ?? "").filter(Boolean),
      changeCause: rs.metadata?.annotations?.[CHANGE_CAUSE],
      template: rs.spec?.template,
    }))
    .filter((r) => r.revision > 0)
    .sort((a, b) => b.revision - a.revision);
}

export const RollbackDialog = memo(function RollbackDialog({ open, onClose, namespace, name, currentRevision, metadata, onDone }: {
  open: boolean;
  onClose: () => void;
  namespace: string;
  name: string;
  /** The Deployment's own deployment.kubernetes.io/revision. */
  currentRevision?: number;
  /** The Deployment's metadata: Argo CD or Flux may put its template back; its uid finds its ReplicaSets. */
  metadata?: GuardMeta & { uid?: string };
  onDone: () => void;
}) {
  const guard = useMemo(() => ({ objects: [{ metadata }] }), [metadata]);
  const { notices } = useGuard(guard);
  const { data: replicaSets, isLoading } = useReplicaSets(namespace, { enabled: open });
  const uid = metadata?.uid;
  const revisions = useMemo(() => deploymentRevisions((replicaSets ?? []) as ReplicaSetLike[], name, uid), [replicaSets, name, uid]);
  // When each rolled out, as the Overview says, not when its ReplicaSet was made.
  const rolledOut = useRevisionTimes(namespace, name, uid, open);
  const current = currentRevision ?? revisions[0]?.revision;
  const fallback = revisions.find((r) => r.revision !== current)?.revision;
  // The page keeps the dialog: each opening starts on the newest earlier
  // revision, and a pick is used only while it is still a revision (a roll
  // back renumbers the revision it went back to).
  const [picked, setPicked] = useState<number | undefined>(undefined);
  useOnChange(open, (o) => {
    if (o) setPicked(undefined);
  });
  const target = picked !== undefined && picked !== current && revisions.some((r) => r.revision === picked) ? picked : fallback;
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  // What going back changes: the chosen revision's template against the current one's.
  const changes = useMemo(() => {
    const from = revisions.find((r) => r.revision === current);
    const to = revisions.find((r) => r.revision === target);
    return from && to && from !== to ? templateChanges(from.template, to.template) : undefined;
  }, [revisions, current, target]);

  const rollBack = async () => {
    if (!target) return;
    setBusy(true);
    try {
      await apiClient.post(`/api/v1/namespaces/${P(namespace)}/deployments/${P(name)}/rollback`, { revision: target });
      kubeToast.success(t("rollback.done", { name, revision: target }));
      // The revision rolled back to has a new number now, and its ReplicaSet scales up.
      void queryClient.invalidateQueries({ queryKey: ["replicasets"] });
      onDone();
      onClose();
    } catch (e) {
      kubeToast.apiError(t("rollback.failed"), e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title={t("rollback.title", { name })} description={t("rollback.description")} size="lg">
      <GuardNotices notices={notices} className="mb-3" />
      {isLoading ? (
        <div className="flex justify-center py-6"><Loader2 className="h-5 w-5 animate-spin text-content-tertiary" /></div>
      ) : revisions.length < 2 ? (
        <p className="py-4 text-sm text-content-secondary">{t("rollback.noEarlier")}</p>
      ) : (
        <fieldset className="max-h-80 space-y-1.5 overflow-y-auto">
          <legend className="sr-only">{t("rollback.revisions")}</legend>
          {revisions.map((r) => {
            const isCurrent = r.revision === current;
            const age = revisionAge(rolledOut.get(r.revision), r.created);
            return (
              <label
                key={r.replicaSet}
                className={cn(
                  "flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2",
                  target === r.revision ? "border-accent bg-accent-subtle" : "border-border hover:bg-surface-inset",
                  isCurrent && "cursor-default opacity-70",
                )}
              >
                <input
                  type="radio"
                  name="revision"
                  className="mt-1 accent-accent"
                  checked={target === r.revision}
                  disabled={isCurrent}
                  onChange={() => setPicked(r.revision)}
                />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2 text-sm">
                    <span className="font-medium text-content">{t("rollback.revision", { revision: r.revision })}</span>
                    {isCurrent && <span className="kg-badge bg-accent-muted text-accent">{t("rollback.current")}</span>}
                    {/* The exact time on hover and the color by age, as AgeText gives every age; an estimate says about. */}
                    {age.date ? <AgeText date={age.date} /> : age.text && <span className="text-xs text-content-tertiary" title={age.title}>{age.text}</span>}
                  </div>
                  {r.changeCause && <p className="text-xs text-content-secondary">{r.changeCause}</p>}
                  <p className="truncate font-mono text-xs text-content-tertiary" title={r.images.join("\n")}>{r.images.join(", ")}</p>
                </div>
              </label>
            );
          })}
        </fieldset>
      )}
      {changes && target && (
        <section className="mt-3 space-y-1.5" aria-label={t("rollback.changes", { revision: target })}>
          <h3 className="text-xs font-medium text-content-secondary">{t("rollback.changes", { revision: target })}</h3>
          {changes.length === 0 ? (
            <p className="text-xs text-content-tertiary">{t("rollback.sameTemplate")}</p>
          ) : (
            <div className="max-h-48 overflow-y-auto rounded-lg border border-border px-3 py-1.5">
              <ChangeFields change={{ id: 0, time: "", action: "updated", resource: "deployments", kind: "Deployment", name, fields: changes }} />
            </div>
          )}
        </section>
      )}
      <Dialog.Footer>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" onClick={() => void rollBack()} disabled={!target || busy || revisions.length < 2}>
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {target ? t("rollback.toRevision", { revision: target }) : t("rollback.rollBack")}
        </Button>
      </Dialog.Footer>
    </Dialog>
  );
});
