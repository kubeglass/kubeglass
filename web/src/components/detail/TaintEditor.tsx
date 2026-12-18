// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * TaintEditor - Inline taint management for node detail view.
 *
 * Displays existing taints as pills with delete buttons, plus
 * a form to add new taints. A node may have a key with several effects
 * (dedicated:NoSchedule and dedicated:NoExecute): each X removes its own,
 * as kubectl taint key:effect- does. Removing one takes no dialog, as
 * Uncordon takes none; adding a NoExecute taint, which evicts the node's
 * pods that don't tolerate it, asks first, as Cordon does.
 */
import { Loader2, Plus, Shield, X } from "lucide-react";
import { useCallback, useState } from "react";

import { confirm } from "@/components/dialogs/ConfirmDialog";
import { kubeToast } from "@/components/notifications/Toast";
import { Button, Select } from "@/components/ui";
import { t } from "@/i18n";
import { apiClient } from "@/lib/api";
import { taintText } from "@/lib/taint";
import { cn } from "@/lib/utils";
const TAINT_EFFECTS = ["NoSchedule", "PreferNoSchedule", "NoExecute"] as const;

interface Taint {
  key: string;
  value?: string;
  effect: string;
}

interface TaintEditorProps {
  nodeName: string;
  taints: Taint[];
  onTaintsChanged?: () => void;
}

/** A taint as kubectl writes it: key=value:Effect, or key:Effect without a value. */
const taintId = (tn: Taint) => `${tn.key}:${tn.effect}`;

export function TaintEditor({ nodeName, taints, onTaintsChanged }: TaintEditorProps) {
  const [showForm, setShowForm] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const [newEffect, setNewEffect] = useState<string>(TAINT_EFFECTS[0]);
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const handleRemoveTaint = useCallback(
    async (taint: Taint) => {
      setRemovingKey(taintId(taint));
      try {
        await apiClient.delete(
          `/api/v1/nodes/${encodeURIComponent(nodeName)}/taint/${encodeURIComponent(taint.key)}?effect=${encodeURIComponent(taint.effect)}`
        );
        kubeToast.success(t("taintEditor.removedTaintFrom", { key: taintText(taint), nodeName }));
        onTaintsChanged?.();
      } catch (e) {
        kubeToast.apiError(t("taintEditor.failedToRemoveTaint"), e);
      } finally {
        setRemovingKey(null);
      }
    },
    [nodeName, onTaintsChanged]
  );

  const handleAddTaint = useCallback(async () => {
    const trimmedKey = newKey.trim();
    if (!trimmedKey) {
      kubeToast.error(t("taintEditor.taintKeyIsRequired"));
      return;
    }
    if (newEffect === "NoExecute") {
      const ok = await confirm({
        title: t("taintEditor.noExecuteTitle", { taint: taintText({ key: trimmedKey, value: newValue.trim(), effect: newEffect }), nodeName }),
        description: t("taintEditor.noExecuteBody", { nodeName }),
        confirmLabel: t("taintEditor.add"),
        variant: "danger",
        guard: {},
      });
      if (!ok) return;
    }
    setAdding(true);
    try {
      await apiClient.post(
        `/api/v1/nodes/${encodeURIComponent(nodeName)}/taint`,
        { key: trimmedKey, value: newValue.trim() || undefined, effect: newEffect }
      );
      kubeToast.success(t("taintEditor.addedTaintTo", { trimmedKey, nodeName }));
      setNewKey("");
      setNewValue("");
      setNewEffect(TAINT_EFFECTS[0]);
      setShowForm(false);
      onTaintsChanged?.();
    } catch (e) {
      kubeToast.apiError(t("taintEditor.failedToAddTaint"), e);
    } finally {
      setAdding(false);
    }
  }, [newKey, newValue, newEffect, nodeName, onTaintsChanged]);

  const handleCancelAdd = useCallback(() => {
    setShowForm(false);
    setNewKey("");
    setNewValue("");
    setNewEffect(TAINT_EFFECTS[0]);
  }, []);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          <Shield className="w-3.5 h-3.5 text-content-tertiary" />
          <h3 className="text-xs text-content-tertiary font-medium">{t("taintEditor.taints")}</h3>
        </div>
        {!showForm && (
          <button
            onClick={() => setShowForm(true)}
            className="flex items-center gap-1 text-xs text-accent hover:text-accent/80 transition-colors cursor-pointer"
          >
            <Plus className="w-3 h-3" />
            {t("taintEditor.addTaint")}
          </button>
        )}
      </div>

      {/* Existing taints */}
      {taints.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {taints.map((item, i) => (
            <span
              key={`${taintId(item)}-${i}`}
              className={cn(
                "inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-mono",
                "bg-status-warning-muted text-status-warning border border-status-warning-muted",
                removingKey === taintId(item) && "opacity-50"
              )}
            >
              {taintText(item)}
              <button
                type="button"
                onClick={() => void handleRemoveTaint(item)}
                disabled={removingKey === taintId(item)}
                className="ml-0.5 hover:text-status-error transition-colors cursor-pointer"
                aria-label={t("taintEditor.removeTaint", { key: taintText(item) })}
              >
                {removingKey === taintId(item) ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <X className="w-3 h-3" />
                )}
              </button>
            </span>
          ))}
        </div>
      ) : (
        <p className="text-xs text-content-tertiary italic">{t("taintEditor.noTaints")}</p>
      )}

      {/* Add taint form */}
      {showForm && (
        <div className="p-3 rounded-lg bg-surface-inset border border-border space-y-3 animate-fade-in">
          {/* On a phone the effect gets a row of its own: PreferNoSchedule doesn't fit a third. */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div>
              <label htmlFor="taint-new-key" className="block text-xs text-content-tertiary mb-1">{t("taintEditor.key")}</label>
              <input
                id="taint-new-key"
                type="text"
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
                placeholder="e.g. node-role"
                className="kg-input w-full px-2 py-1 text-xs font-mono"
              />
            </div>
            <div>
              <label htmlFor="taint-new-value" className="block text-xs text-content-tertiary mb-1">
                {t("taintEditor.value")} <span className="text-content-tertiary">{t("taintEditor.opt")}</span>
              </label>
              <input
                id="taint-new-value"
                type="text"
                value={newValue}
                onChange={(e) => setNewValue(e.target.value)}
                placeholder={t("taintEditor.eGWorker")}
                className="kg-input w-full px-2 py-1 text-xs font-mono"
              />
            </div>
            <div>
              <label htmlFor="taint-new-effect" className="block text-xs text-content-tertiary mb-1">{t("taintEditor.effect")}</label>
              <Select
                id="taint-new-effect"
                value={newEffect}
                onChange={setNewEffect}
                className="w-full text-xs font-mono"
                options={TAINT_EFFECTS.map((e) => ({ value: e, label: e }))}
              />
            </div>
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button
              onClick={handleCancelAdd}
              variant="ghost"
              className="text-xs"
            >
              {t("common.cancel")}
            </Button>
            <Button
              onClick={() => void handleAddTaint()}
              disabled={adding || !newKey.trim()}
              variant="primary"
              className={cn(
                "text-xs",
                (adding || !newKey.trim()) && "opacity-50 cursor-not-allowed"
              )}
            >
              {adding && <Loader2 className="w-3 h-3 animate-spin" />}
              {t("taintEditor.add")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
