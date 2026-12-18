// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Toast with countdown-based undo for destructive actions (delete, scale-down, etc.). */
import { useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { confirm } from "@/components/dialogs/ConfirmDialog";
import { kubeToast } from "@/components/notifications/Toast";
import { Button } from "@/components/ui";
import { useNow } from "@/hooks/useNow";
import { t } from "@/i18n";
import { apiClient } from "@/lib/api";
import { clusterMarksOf } from "@/lib/cluster-marks";
import { restoreDeleted, scaleBack } from "@/lib/undo";
import { cn, isMac } from "@/lib/utils";
import { UNDO_WINDOW_MS, useWorkspaceStore } from "@/stores/workspaceStore";
import type { UndoEntry } from "@/types/kubernetes";
/** Interval (ms) between countdown ticks for the progress bar. */
const TICK_INTERVAL = 100;

/** Internal state for a single rendered undo toast. */
interface ToastState {
  /** The undo entry from the store. */
  entry: UndoEntry;
  /** Remaining time in ms. */
  remaining: number;
  /** Whether the undo API call is in progress. */
  isUndoing: boolean;
  /** The deleted object is still being deleted; the undo waits until it is gone. */
  waiting: boolean;
  /** Whether the undo was successful (shows check icon briefly). */
  undone: boolean;
  /** Whether the toast is in its exit animation. */
  exiting: boolean;
}

/**
 * The snapshot to apply for an undo of another change than a delete or a
 * scale. Its resourceVersion is dropped: the change being undone moved
 * the object past it, so the API server would refuse it as a conflict.
 */
export function undoManifest(snapshot: string): string {
  return snapshot.replace(/^ {2}resourceVersion: .*\n/m, "");
}

/** What was done, by the object's name: "Scaled api-gateway to 5 replicas". */
export function describeAction(entry: UndoEntry): string {
  const resource = entry.resourceName;
  switch (entry.action) {
    case "delete": return t("undo.deleted", { resource });
    case "scale": return entry.replicas === undefined ? t("undo.scaled", { resource }) : t("resourceList.scale.doneOne", { name: resource, count: entry.replicas });
    case "restart": return t("undo.restarted", { resource });
    case "rollback": return t("undo.rolledBack", { resource });
    default: return t("undo.updated", { resource });
  }
}

/** A touch screen has no keyboard to press ⌘Z on. */
const touchOnly = () => typeof window !== "undefined" && !!window.matchMedia?.("(hover: none) and (pointer: coarse)").matches;

/** A single undo toast with countdown, progress bar, and undo button. */
function UndoToastItem({
  state,
  onUndo,
  onDismiss,
}: {
  state: ToastState;
  onUndo: (id: string) => void;
  onDismiss: (id: string) => void;
}) {
  const progressPercent = (state.remaining / UNDO_WINDOW_MS) * 100;
  const [touch] = useState(touchOnly);

  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-lg border shadow-lg transition-all duration-300 ease-out",
        "bg-[var(--surface-elevated)] border-[var(--border)]",
        "w-90 max-w-[calc(100vw-2rem)]",
        state.exiting
          ? "opacity-0 translate-x-8 scale-95"
          : "opacity-100 translate-x-0 scale-100",
        state.undone
          ? "border-status-success/50"
          : "border-[var(--border)]",
      )}
    >
      {/* Progress bar - shrinks as countdown ticks down */}
      <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-[var(--border)]" aria-hidden="true">
        <div
          className={cn(
            "h-full transition-all ease-linear",
            state.undone ? "bg-status-success" : "bg-accent",
          )}
          style={{
            width: `${progressPercent}%`,
            transitionDuration: `${TICK_INTERVAL}ms`,
          }}
        />
      </div>

      <div className="flex items-center gap-3 px-4 py-3">
        {/* Status icon */}
        <div className="flex-shrink-0">
          {state.undone ? (
            <Check className="w-4 h-4 text-status-success" />
          ) : state.isUndoing ? (
            <Loader2 className="w-4 h-4 text-accent animate-spin" />
          ) : (
            <Undo2 className="w-4 h-4 text-content-secondary" />
          )}
        </div>

        {/* Description */}
        <div className="flex-1 min-w-0">
          <p className="line-clamp-2 break-words text-sm text-content">
            {state.undone ? t("undo.undone") : state.waiting ? t("undo.waiting", { name: state.entry.resourceName }) : describeAction(state.entry)}
          </p>
          {!state.undone && !state.isUndoing && (
            <>
              {/* The seconds tick; a screen reader hears the sentence beside them once. */}
              <p className="mt-0.5 truncate text-xs tabular-nums text-content-tertiary" aria-hidden="true">
                {t("undo.onCluster", { cluster: state.entry.cluster })} · {t("undo.remaining", { seconds: Math.ceil(state.remaining / 1000) })}
                {!touch && <> · <kbd className="font-mono">{isMac ? "⌘" : /* i18n-ignore */ "Ctrl+"}Z</kbd></>}
              </p>
              <span className="sr-only">{t("undo.canUndoFor", { cluster: state.entry.cluster, count: UNDO_WINDOW_MS / 1000 })}</span>
            </>
          )}
        </div>

        {/* Action buttons */}
        <div className="flex items-center gap-1 flex-shrink-0">
          {!state.undone && !state.isUndoing && (
            <Button
              type="button"
              onClick={() => onUndo(state.entry.id)}
              variant="primary"
              size="xs"
              className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--surface-elevated)]"
              aria-label={t("undo.undo2", { entry: describeAction(state.entry) })}
            >
              {t("undo.undo")}
            </Button>
          )}
          <button
            type="button"
            onClick={() => onDismiss(state.entry.id)}
            className="p-1 rounded-md text-[var(--content-tertiary)] hover:text-[var(--content)] hover:bg-[var(--surface-secondary)] transition-colors"
            aria-label={state.waiting ? t("undo.stopWaiting") : t("undo.dismiss")}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}

/** How long the exit transition takes (matches duration-300 plus a little slack). */
const EXIT_MS = 350;

/** How long "Undone!" stays on screen before the toast leaves. */
const SUCCESS_MS = 1500;

type ToastUi = Pick<ToastState, "isUndoing" | "waiting" | "undone" | "exiting">;
const DEFAULT_UI: ToastUi = { isUndoing: false, waiting: false, undone: false, exiting: false };

/**
 * UndoToast - Mount once at the app root to display undo toasts.
 *
 * Shows one toast per active undo entry in the workspace store, stacked in
 * the bottom-right corner. Time remaining is derived from each entry's
 * timestamp; only per-toast UI state lives here.
 */
export function UndoToast() {
  const undoEntries = useWorkspaceStore((s) => s.undoEntries);
  const expireUndo = useWorkspaceStore((s) => s.expireUndo);
  const removeUndo = useWorkspaceStore((s) => s.removeUndo);
  const queryClient = useQueryClient();
  const now = useNow(TICK_INTERVAL);
  const [ui, setUi] = useState<Record<string, ToastUi>>({});
  // Undos waiting for a deleted object to go, which dismissing stops.
  const waits = useRef(new Map<string, AbortController>());

  const updateUi = useCallback((id: string, patch: Partial<ToastUi>) => {
    setUi((prev) => ({ ...prev, [id]: { ...DEFAULT_UI, ...prev[id], ...patch } }));
  }, []);

  const toasts: ToastState[] = undoEntries
    .filter((entry) => !entry.expired)
    .map((entry) => {
      const state = { ...DEFAULT_UI, ...ui[entry.id] };
      const remaining = Math.max(0, UNDO_WINDOW_MS - (now - entry.timestamp));
      // A toast whose window ran out leaves on its own unless an undo is in flight.
      const timedOut = remaining === 0 && !state.isUndoing && !state.undone;
      return { entry, remaining, ...state, exiting: state.exiting || timedOut };
    });

  // Once a timed-out toast has animated away, close its undo window in the store.
  const timedOutIds = toasts
    .filter((toast) => toast.remaining === 0 && !toast.isUndoing && !toast.undone)
    .map((toast) => toast.entry.id)
    .join(",");
  useEffect(() => {
    if (!timedOutIds) return;
    const timer = setTimeout(() => timedOutIds.split(",").forEach(expireUndo), EXIT_MS);
    return () => clearTimeout(timer);
  }, [timedOutIds, expireUndo]);

  const handleUndo = useCallback(
    async (id: string) => {
      const entry = undoEntries.find((e) => e.id === id);
      if (!entry || entry.expired) return;
      // The object's cluster, whichever one the app shows now; on production it asks first, as other changes do.
      if (clusterMarksOf(entry.cluster).production) {
        const ok = await confirm({
          title: t("undo.confirmTitle", { cluster: entry.cluster }),
          description: t("undo.confirmBody", { entry: describeAction(entry), cluster: entry.cluster }),
          confirmLabel: t("undo.undo"),
          variant: "warning",
          guard: { clusters: [entry.cluster] },
        });
        if (!ok) return;
      }
      updateUi(id, { isUndoing: true });
      const stop = new AbortController();
      waits.current.set(id, stop);
      const name = entry.resourceName;
      // The toast goes once its undo is done, or done with.
      const leave = (after: number) => setTimeout(() => {
        updateUi(id, { exiting: true });
        setTimeout(() => removeUndo(id), EXIT_MS);
      }, after);
      try {
        let done: string;
        if (entry.action === "delete" && entry.objectPath) {
          // Only once the object is gone: one still being deleted takes an
          // apply as a change to itself, and goes anyway.
          const outcome = await restoreDeleted(entry.objectPath, entry.snapshot, entry.cluster, { signal: stop.signal, onWaiting: () => updateUi(id, { waiting: true }) });
          if (outcome.kind !== "restored") {
            updateUi(id, { isUndoing: false, waiting: false });
            if (outcome.kind === "exists") {
              kubeToast.info(t("undo.existsAgain", { name }));
              leave(0);
            } else if (outcome.kind === "stillDeleting") {
              kubeToast.error(t("undo.stillDeleting", { name, seconds: outcome.seconds }));
              leave(0);
            } else if (outcome.kind === "notThere") {
              kubeToast.error(t("undo.notThere", { name }));
            }
            return;
          }
          done = t("undo.restored", { name });
        } else if (entry.action === "scale" && entry.scalePath && entry.previousReplicas !== undefined) {
          await scaleBack(entry.scalePath, entry.previousReplicas, entry.cluster);
          done = t("undo.scaledBack", { name, count: entry.previousReplicas });
        } else {
          await apiClient.post("/api/v1/apply?force=true", { yaml: undoManifest(entry.snapshot) }, { retries: 0, cluster: entry.cluster });
          done = t("undo.restored", { name });
        }
        updateUi(id, { isUndoing: false, waiting: false, undone: true });
        kubeToast.success(done);
        for (const key of ["pods", "deployments", "services", "events", "resource-detail", "objects"]) {
          void queryClient.invalidateQueries({ queryKey: [key] });
        }
        leave(SUCCESS_MS);
      } catch (err) {
        updateUi(id, { isUndoing: false, waiting: false });
        kubeToast.apiError(t("undo.undoFailed"), err);
      } finally {
        waits.current.delete(id);
      }
    },
    [undoEntries, updateUi, removeUndo, queryClient],
  );

  const handleDismiss = useCallback(
    (id: string) => {
      // While an undo waits for the object to go, this stops the wait.
      waits.current.get(id)?.abort();
      updateUi(id, { exiting: true });
      setTimeout(() => expireUndo(id), EXIT_MS);
    },
    [updateUi, expireUndo],
  );

  // useGlobalKeyboard dispatches this when the user presses Cmd/Ctrl+Z outside text inputs.
  useEffect(() => {
    const handler = (e: Event) => {
      const id = (e as CustomEvent<{ id: string }>).detail?.id;
      if (id) void handleUndo(id);
    };
    window.addEventListener("kubeglass:trigger-undo", handler);
    return () => window.removeEventListener("kubeglass:trigger-undo", handler);
  }, [handleUndo]);

  // Mounted while empty too, so a screen reader hears each toast as it arrives,
  // politely and on its own (not atomic): a new toast doesn't repeat the others.
  return (
    <div
      className="fixed bottom-4 right-4 z-[9999] flex flex-col-reverse gap-2"
      // Other toasts keep clear of it (toastPlacement).
      data-undo-stack=""
      role="status"
      aria-atomic="false"
      aria-label={t("undo.undoNotifications")}
    >
      {toasts.map((state) => (
        <UndoToastItem
          key={state.entry.id}
          state={state}
          onUndo={(id) => void handleUndo(id)}
          onDismiss={handleDismiss}
        />
      ))}
    </div>
  );
}
