// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * MetadataEditor - Inline editable label and annotation pills.
 *
 * Displays labels/annotations as colored pills. The pencil edits a value,
 * the X removes it: at once with an Undo, or after asking on a cluster
 * marked production, as the YAML tab's Apply asks. "+" adds new entries. Changes are applied via
 * PATCH /api/v1/namespaces/{ns}/{resource}/{name}/metadata, with ?group=
 * for a resource of a group, so a custom resource's plural can't be taken
 * for a built-in one's.
 */
import { Check, Loader2, Pencil, Plus, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { confirm } from "@/components/dialogs/ConfirmDialog";
import { kubeToast } from "@/components/notifications/Toast";
import { t } from "@/i18n";
import { apiClient } from "@/lib/api";
import type { GuardMeta } from "@/lib/change-guard";
import { currentClusterMarks } from "@/lib/cluster-marks";
import { cn } from "@/lib/utils";
interface MetadataEditorProps {
  kind: "labels" | "annotations";
  entries: Record<string, string>;
  resourceKind: string;
  /** The resource's API group, "" for the core group. */
  group?: string;
  resourceName: string;
  namespace: string;
  onChanged?: () => void;
  /** The object's metadata, for what a confirmation says about it (GitOps, production). */
  guard?: GuardMeta;
}

export function MetadataEditor({
  kind,
  entries,
  resourceKind,
  group = "",
  resourceName,
  namespace,
  onChanged,
  guard,
}: MetadataEditorProps) {
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const editInputRef = useRef<HTMLInputElement>(null);

  const isLabels = kind === "labels";
  const pillColor = isLabels
    ? "bg-accent-muted text-accent border-accent/20"
    : "bg-accent-purple-muted text-accent-purple border-accent-purple/20";

  // Focus edit input when editing starts
  useEffect(() => {
    if (editingKey && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [editingKey]);

  const patchMetadata = useCallback(
    async (patch: Record<string, string | null>) => {
      const payload = { [kind]: patch };
      // Cluster-scoped resources, such as nodes, have no namespace in the path.
      const base = namespace ? `/api/v1/namespaces/${encodeURIComponent(namespace)}` : "/api/v1";
      const inGroup = group ? `?group=${encodeURIComponent(group)}` : "";
      await apiClient.patch(`${base}/${encodeURIComponent(resourceKind)}/${encodeURIComponent(resourceName)}/metadata${inGroup}`, payload);
    },
    [kind, namespace, resourceKind, group, resourceName]
  );

  const handleStartEdit = useCallback(
    (key: string, currentValue: string) => {
      setEditingKey(key);
      setEditValue(currentValue);
    },
    []
  );

  const handleCancelEdit = useCallback(() => {
    setEditingKey(null);
    setEditValue("");
  }, []);

  // The value's pencil takes the focus back once the field is gone.
  const rootRef = useRef<HTMLDivElement>(null);
  const cancelEditTo = useCallback((key: string) => {
    handleCancelEdit();
    requestAnimationFrame(() => [...(rootRef.current?.querySelectorAll<HTMLElement>("[data-edit-key]") ?? [])].find((b) => b.dataset.editKey === key)?.focus());
  }, [handleCancelEdit]);

  const handleSaveEdit = useCallback(async () => {
    if (!editingKey) return;
    setSaving(true);
    try {
      await patchMetadata({ [editingKey]: editValue });
      kubeToast.success(t(isLabels ? "metadata.labelUpdated" : "metadata.annotationUpdated", { key: editingKey }));
      setEditingKey(null);
      setEditValue("");
      onChanged?.();
    } catch (e) {
      kubeToast.apiError(t(isLabels ? "metadata.labelUpdateFailed" : "metadata.annotationUpdateFailed"), e);
    } finally {
      setSaving(false);
    }
  }, [editingKey, editValue, isLabels, patchMetadata, onChanged]);

  // Puts a removed value back, from the removal's Undo.
  const restore = useCallback(async (key: string, value: string) => {
    try {
      await patchMetadata({ [key]: value });
      kubeToast.success(t(isLabels ? "metadata.labelRestored" : "metadata.annotationRestored", { key }));
      onChanged?.();
    } catch (e) {
      kubeToast.apiError(t(isLabels ? "metadata.labelAddFailed" : "metadata.annotationAddFailed"), e);
    }
  }, [isLabels, patchMetadata, onChanged]);

  const handleRemove = useCallback(
    async (key: string) => {
      const value = entries[key] ?? "";
      // A production cluster asks first, as Apply does; elsewhere the toast has an Undo.
      const production = currentClusterMarks().production;
      if (production) {
        const ok = await confirm({
          title: t(isLabels ? "metadata.removeLabelTitle" : "metadata.removeAnnotationTitle", { key, name: resourceName }),
          description: t(isLabels ? "metadata.removeLabelBody" : "metadata.removeAnnotationBody", { name: resourceName }),
          confirmLabel: t("metadata.removeConfirm"),
          variant: "warning",
          guard: { objects: [{ metadata: guard }] },
        });
        if (!ok) return;
      }
      setRemovingKey(key);
      try {
        await patchMetadata({ [key]: null });
        const removed = t(isLabels ? "metadata.labelRemoved" : "metadata.annotationRemoved", { key });
        if (production) kubeToast.success(removed);
        else kubeToast.action(removed, t("undo.undo"), () => void restore(key, value));
        onChanged?.();
      } catch (e) {
        kubeToast.apiError(t(isLabels ? "metadata.labelRemoveFailed" : "metadata.annotationRemoveFailed"), e);
      } finally {
        setRemovingKey(null);
      }
    },
    [entries, isLabels, resourceName, guard, patchMetadata, restore, onChanged]
  );

  const handleAdd = useCallback(async () => {
    const trimmedKey = newKey.trim();
    if (!trimmedKey) {
      kubeToast.error(t("metadata.keyIsRequired"));
      return;
    }
    setSaving(true);
    try {
      await patchMetadata({ [trimmedKey]: newValue });
      kubeToast.success(t(isLabels ? "metadata.labelAdded" : "metadata.annotationAdded", { key: trimmedKey }));
      setNewKey("");
      setNewValue("");
      setShowAddForm(false);
      onChanged?.();
    } catch (e) {
      kubeToast.apiError(t(isLabels ? "metadata.labelAddFailed" : "metadata.annotationAddFailed"), e);
    } finally {
      setSaving(false);
    }
  }, [newKey, newValue, isLabels, patchMetadata, onChanged]);

  const handleCancelAdd = useCallback(() => {
    setShowAddForm(false);
    setNewKey("");
    setNewValue("");
  }, []);

  const sortedEntries = Object.entries(entries).sort(([a], [b]) => a.localeCompare(b));

  return (
    <div ref={rootRef} className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-xs text-content-tertiary font-medium">{isLabels ? t("metadata.labels") : t("metadata.annotations")}</h3>
        {!showAddForm && (
          <button
            onClick={() => setShowAddForm(true)}
            className="flex items-center gap-1 text-xs text-accent hover:text-accent/80 transition-colors cursor-pointer"
          >
            <Plus className="w-3 h-3" />
            {t("metadata.add")}
          </button>
        )}
      </div>

      {/* Existing entries as pills */}
      {sortedEntries.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {sortedEntries.map(([key, value]) => (
            <span
              key={key}
              className={cn(
                "inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs border",
                pillColor,
                removingKey === key && "opacity-50"
              )}
            >
              <span className="font-mono font-medium">{key}</span>
              <span className="text-content-tertiary">:</span>
              {editingKey === key ? (
                <span className="inline-flex items-center gap-0.5">
                  <input
                    ref={editInputRef}
                    type="text"
                    value={editValue}
                    onChange={(e) => setEditValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleSaveEdit();
                      if (e.key === "Escape") {
                        // This edit only; the next Esc closes the editor.
                        e.preventDefault();
                        cancelEditTo(key);
                      }
                    }}
                    className="w-24 bg-surface border border-border rounded px-1 py-0 text-xs text-content font-mono focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
                  />
                  <button
                    onClick={() => void handleSaveEdit()}
                    disabled={saving}
                    className="hover:text-status-success transition-colors cursor-pointer"
                    aria-label={t("common.save")}
                  >
                    {saving ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Check className="w-3 h-3" />
                    )}
                  </button>
                  <button
                    onClick={handleCancelEdit}
                    className="hover:text-status-error transition-colors cursor-pointer"
                    aria-label={t("common.cancel")}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ) : (
                <>
                  <span className="font-mono truncate max-w-[200px]" title={value}>
                    {value}
                  </span>
                  <button
                    data-edit-key={key}
                    onClick={() => handleStartEdit(key, value)}
                    // Always shown, as the X is: phones never hover.
                    className="ml-0.5 hover:text-accent transition-colors cursor-pointer"
                    aria-label={t("metadata.edit", { key })}
                  >
                    <Pencil className="w-2.5 h-2.5" />
                  </button>
                  <button
                    onClick={() => void handleRemove(key)}
                    disabled={removingKey === key}
                    className="ml-0.5 hover:text-status-error transition-colors cursor-pointer"
                    aria-label={t("metadata.remove", { key })}
                  >
                    {removingKey === key ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <X className="w-3 h-3" />
                    )}
                  </button>
                </>
              )}
            </span>
          ))}
        </div>
      ) : (
        <p className="text-xs text-content-tertiary italic">{isLabels ? t("metadata.noLabels") : t("metadata.noAnnotations")}</p>
      )}

      {/* Add form */}
      {showAddForm && (
        <div className="p-3 rounded-lg bg-surface-inset border border-border space-y-2 animate-fade-in">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor="metadata-new-key" className="block text-xs text-content-tertiary mb-1">{t("metadata.key")}</label>
              <input
                id="metadata-new-key"
                type="text"
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
                placeholder={t("metadata.eGAppKubernetes")}
                className="w-full bg-surface border border-border rounded px-2 py-1 text-xs text-content font-mono placeholder:text-content-tertiary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
              />
            </div>
            <div>
              <label htmlFor="metadata-new-value" className="block text-xs text-content-tertiary mb-1">{t("metadata.value")}</label>
              <input
                id="metadata-new-value"
                type="text"
                value={newValue}
                onChange={(e) => setNewValue(e.target.value)}
                placeholder="e.g. my-app"
                className="w-full bg-surface border border-border rounded px-2 py-1 text-xs text-content font-mono placeholder:text-content-tertiary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
              />
            </div>
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              onClick={handleCancelAdd}
              className="px-2.5 py-1 text-xs text-content-secondary hover:text-content transition-colors rounded hover:bg-surface cursor-pointer"
            >
              {t("common.cancel")}
            </button>
            <button
              onClick={() => void handleAdd()}
              disabled={saving || !newKey.trim()}
              className={cn(
                "flex items-center gap-1 px-3 py-1 text-xs font-medium rounded transition-colors cursor-pointer",
                "bg-accent text-accent-contrast hover:bg-accent/90",
                (saving || !newKey.trim()) && "opacity-50 cursor-not-allowed"
              )}
            >
              {saving && <Loader2 className="w-3 h-3 animate-spin" />}
              {t("metadata.add")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
