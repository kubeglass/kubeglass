// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * An object's metadata in one panel: its UID, when it was created, since
 * when it is deleting and the finalizers that keep it, what owns it, a few facts of its kind (a pod's IPs and QoS), then its labels
 * (the first six, the rest behind "+N more") and its annotations, folded
 * away until asked for. Both can be edited in place.
 */
import { Check, ChevronDown, Pencil } from "lucide-react";
import { memo, type ReactNode, type Ref, useEffect, useId, useMemo, useRef, useState } from "react";

import { useSharedNow } from "@/hooks/useNow";
import { t } from "@/i18n";
import { formatDateTime } from "@/lib/date-format";
import { cn, formatAge } from "@/lib/utils";

import { DrillableAnnotations, DrillableLabelSet, DrillableOwner } from "./DrillableLink";
import { MetadataEditor } from "./MetadataEditor";
import { MetaRow } from "./shared";

/** Labels shown before "+N more". */
const LABELS_SHOWN = 6;

export interface PanelMetadata {
  uid?: string;
  creationTimestamp?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  ownerReferences?: { kind: string; name: string }[];
  /** When it goes: for a pod the end of its grace period, else when it was deleted. Set while finalizers or a grace period keep it. */
  deletionTimestamp?: string;
  /** A pod's grace period, which its deletionTimestamp is that long after the delete. */
  deletionGracePeriodSeconds?: number;
  /** What has to be done before the API server removes it after a delete. */
  finalizers?: string[];
  /** A pod whose containers have all stopped. */
  containersStopped?: boolean;
}

/** When a delete was asked, from deletionTimestamp and the grace period it adds (a pod's). */
function deletionAsked(at: string, graceSeconds = 0): string {
  const ms = Date.parse(at);
  return Number.isNaN(ms) || graceSeconds <= 0 ? at : new Date(ms - graceSeconds * 1000).toISOString();
}

/** When the delete was, and how long ago, which ticks: the panel re-renders only when the object changes. */
function DeletingSince({ at }: { at: string }) {
  useSharedNow();
  return (
    <time dateTime={at} title={formatDateTime(at, { seconds: true })}>
      {formatDateTime(at)}
      <span className="text-content-tertiary"> · {t("overviewTab.ago", { age: formatAge(at) })}</span>
    </time>
  );
}

/** The Edit / Done switch of the labels or annotations. */
function EditToggle({ editing, onToggle, label, doneLabel, ref }: { editing: boolean; onToggle: () => void; label: string; doneLabel: string; ref?: Ref<HTMLButtonElement> }) {
  return (
    <button
      ref={ref}
      type="button"
      onClick={onToggle}
      className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs text-content-tertiary transition-colors hover:bg-surface-inset hover:text-content"
      aria-pressed={editing}
      aria-label={editing ? doneLabel : label}
    >
      {editing ? <Check className="size-3" aria-hidden /> : <Pencil className="size-3" aria-hidden />}
      {editing ? t("overviewTab.done") : t("common.edit")}
    </button>
  );
}

export const MetadataPanel = memo(function MetadataPanel({ metadata, namespace, name, resource, group = "", listId, canPatch, onChanged, children }: {
  metadata: PanelMetadata;
  /** "" for cluster-scoped objects. */
  namespace: string;
  name: string;
  /** The plural resource and its API group, for the label and annotation patches. */
  resource: string;
  group?: string;
  /** The list a label opens, filtered by it. */
  listId: string;
  canPatch: boolean;
  onChanged?: () => void;
  /** Rows of the object's kind, after the owner. */
  children?: ReactNode;
}) {
  const [editing, setEditing] = useState<"labels" | "annotations" | null>(null);
  // What a removal's confirmation reads of the object: its name, labels and annotations (GitOps, production).
  const guard = useMemo(() => ({ name, namespace, labels: metadata.labels, annotations: metadata.annotations }), [name, namespace, metadata.labels, metadata.annotations]);
  const labelsToggle = useRef<HTMLButtonElement>(null);
  const annotationsToggle = useRef<HTMLButtonElement>(null);
  const editorBox = useRef<HTMLDivElement>(null);
  // Esc in the open editor or on its Done button (that a field in it didn't
  // take) closes it and gives the focus back to its Edit button; the page's
  // Esc goes back to the list only after that.
  useEffect(() => {
    const box = editorBox.current;
    if (!editing || !box) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      setEditing(null);
      (editing === "labels" ? labelsToggle : annotationsToggle).current?.focus();
    };
    box.addEventListener("keydown", onKey);
    return () => box.removeEventListener("keydown", onKey);
  }, [editing]);
  const [annotationsOpen, setAnnotationsOpen] = useState(false);
  const annotationsId = useId();
  const labels = metadata.labels ?? {};
  const annotations = metadata.annotations ?? {};
  const labelCount = Object.keys(labels).length;
  const annotationCount = Object.keys(annotations).length;
  const created = metadata.creationTimestamp;
  // When the delete was asked: a pod's deletionTimestamp is the end of its
  // grace period. Once its containers stopped, the kubelet's last delete
  // (grace 0) moves it to then, and a force delete of a finished pod looks
  // the same: when it was asked is lost, so the card gives no time.
  const askedLost = metadata.containersStopped === true && metadata.deletionGracePeriodSeconds === 0;
  const deleting = metadata.deletionTimestamp && !askedLost && deletionAsked(metadata.deletionTimestamp, metadata.deletionGracePeriodSeconds);
  const finalizers = metadata.finalizers ?? [];
  const showAnnotations = annotationsOpen || editing === "annotations";

  return (
    <section className="kg-card-flat space-y-4 p-4" aria-labelledby={`${annotationsId}-title`}>
      <h2 id={`${annotationsId}-title`} className="kg-section-title">{t("overviewTab.metadata")}</h2>
      {/* The namespace, age and node are in the page header. */}
      <dl className="text-sm">
        <MetaRow /* i18n-ignore */ label="UID">
          <span className="select-all break-all font-mono text-xs text-content-tertiary">{metadata.uid ?? "-"}</span>
        </MetaRow>
        <MetaRow label={t("overviewTab.created")}>
          {created ? (
            <time dateTime={created} title={formatDateTime(created, { seconds: true })}>
              {formatDateTime(created)}
              <span className="text-content-tertiary"> · {t("overviewTab.ago", { age: formatAge(created) })}</span>
            </time>
          ) : "-"}
        </MetaRow>
        {deleting && (
          <MetaRow label={t("overviewTab.deletingSince")}>
            <DeletingSince at={deleting} />
          </MetaRow>
        )}
        {metadata.deletionTimestamp && askedLost && (
          <MetaRow label={t("overviewTab.deleting")}>{t("overviewTab.deletingStopped")}</MetaRow>
        )}
        {finalizers.length > 0 && (
          <MetaRow label={t("overviewTab.finalizers")}>
            <ul className="space-y-0.5 text-right">
              {finalizers.map((f) => <li key={f} className="break-all font-mono text-xs">{f}</li>)}
            </ul>
          </MetaRow>
        )}
        {metadata.ownerReferences && metadata.ownerReferences.length > 0 && (
          <MetaRow label={t("overviewTab.owner")}>
            <span className="flex flex-wrap justify-end gap-1">
              {metadata.ownerReferences.map((o, i) => (
                <DrillableOwner key={i} kind={o.kind} name={o.name} namespace={namespace} />
              ))}
            </span>
          </MetaRow>
        )}
        {children}
      </dl>

      <div className="space-y-2" ref={editing === "labels" ? editorBox : undefined}>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-content-secondary">{t("overviewTab.labels", { count: labelCount })}</h3>
          {canPatch && (
            <EditToggle ref={labelsToggle} label={t("metadataPanel.editLabels")} doneLabel={t("metadataPanel.doneLabels")} editing={editing === "labels"} onToggle={() => setEditing(editing === "labels" ? null : "labels")} />
          )}
        </div>
        {editing === "labels" ? (
          <MetadataEditor kind="labels" entries={labels} resourceKind={resource} group={group} resourceName={name} namespace={namespace} onChanged={onChanged} guard={guard} />
        ) : labelCount > 0 ? (
          <DrillableLabelSet labels={labels} max={LABELS_SHOWN} list={listId} />
        ) : (
          <p className="text-xs text-content-tertiary">{t("overviewTab.noLabels")}</p>
        )}
      </div>

      <div className="space-y-2 border-t border-border pt-3" ref={editing === "annotations" ? editorBox : undefined}>
        <div className="flex items-center justify-between gap-2">
          {annotationCount > 0 ? (
            <button
              type="button"
              onClick={() => setAnnotationsOpen((o) => !o)}
              aria-expanded={showAnnotations}
              aria-controls={annotationsId}
              className="-mx-1 inline-flex items-center gap-1 rounded px-1 text-xs font-medium text-content-secondary hover:text-content"
            >
              <ChevronDown className={cn("size-3.5 transition-transform motion-reduce:transition-none", !showAnnotations && "-rotate-90")} aria-hidden />
              {t("overviewTab.annotations", { count: annotationCount })}
            </button>
          ) : (
            <h3 className="text-xs font-medium text-content-secondary">{t("overviewTab.annotations", { count: 0 })}</h3>
          )}
          {canPatch && (
            <EditToggle ref={annotationsToggle} label={t("metadataPanel.editAnnotations")} doneLabel={t("metadataPanel.doneAnnotations")} editing={editing === "annotations"} onToggle={() => setEditing(editing === "annotations" ? null : "annotations")} />
          )}
        </div>
        <div id={annotationsId}>
          {editing === "annotations" ? (
            <MetadataEditor kind="annotations" entries={annotations} resourceKind={resource} group={group} resourceName={name} namespace={namespace} onChanged={onChanged} guard={guard} />
          ) : annotationCount === 0 ? (
            <p className="text-xs text-content-tertiary">{t("overviewTab.noAnnotations")}</p>
          ) : showAnnotations && (
            <DrillableAnnotations annotations={annotations} />
          )}
        </div>
      </div>
    </section>
  );
});
