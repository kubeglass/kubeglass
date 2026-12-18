// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Debug a pod as kubectl debug does: pick an image (busybox, netshoot,
 * alpine or any other) and the container to target, and an ephemeral
 * container joins the pod and its shell opens in the dock. It is the No
 * shell panel's debug container (lib/terminal/debug-container.ts), with the
 * image and the target to choose; one already running for them is used
 * again.
 */
import { useQuery } from "@tanstack/react-query";
import { Bug, Check, Copy, Loader2 } from "lucide-react";
import { Fragment, memo, useEffect, useId, useMemo, useRef, useState } from "react";

import { GuardNotices, useGuard } from "@/components/dialogs/GuardNotices";
import { Button, Select } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import { useNamespaces } from "@/hooks/kube-query/resource-hooks";
import { useCopyToClipboard } from "@/hooks/ui/useCopyToClipboard";
import { t } from "@/i18n";
import { apiClient, P } from "@/lib/api";
import {
  DEBUG_IMAGES,
  debugContainerFor,
  debugFailure,
  debuggerReadsTargetFiles,
  debuggerWouldReadTargetFiles,
  kubectlDebugArgs,
  podSecurityLevel,
  restrictedDebugUser,
  runningDebugger,
  TARGET_ROOT,
} from "@/lib/terminal/debug-container";
import { shellContainer, shellContainers, type ShellPod } from "@/lib/terminal/dock";
import { cn, isWindows } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { useTerminalStore } from "@/stores/terminalStore";

import { warnDebuggerCantRead } from "./debugNotice";
import { KeepFlags } from "./KeepFlags";

/** The parts of a pod the dialog reads. */
export type DebugPod = ShellPod & {
  metadata?: { name?: string; namespace?: string; annotations?: Record<string, string> };
  spec?: ShellPod["spec"] & {
    securityContext?: { runAsUser?: number; runAsGroup?: number };
    ephemeralContainers?: { name: string; image?: string; targetContainerName?: string; securityContext?: { runAsUser?: number; runAsGroup?: number; capabilities?: { add?: string[]; drop?: string[] } } }[];
  };
  status?: ShellPod["status"] & { ephemeralContainerStatuses?: { name: string; state?: { running?: unknown } }[] };
};

/** What an image reference may look like: no spaces, nothing a shell would read. */
const IMAGE_REF = /^[a-z0-9][a-z0-9._\-/:@]*$/i;

const OTHER = "other";

/** How long the dialog waits for its container: a big image (netshoot) on a busy node takes minutes. */
const START_TIMEOUT_MS = 5 * 60_000;

export const DebugContainerDialog = memo(function DebugContainerDialog({ open, onClose, namespace, pod, container, podData }: {
  open: boolean;
  onClose: () => void;
  namespace: string;
  pod: string;
  /** The container to target first, such as the one with the problem. */
  container?: string;
  /** The pod, when the page has it; read here otherwise. */
  podData?: DebugPod;
}) {
  const id = useId();
  const { data: fetched, error: loadError } = useQuery({
    queryKey: ["debug-pod", namespace, pod],
    queryFn: async ({ signal }) => (await apiClient.get<{ data?: DebugPod }>(`/api/v1/namespaces/${P(namespace)}/pods/${P(pod)}`, { signal }))?.data,
    enabled: open && !podData,
    staleTime: 0,
  });
  const data = podData ?? fetched;
  // What the namespace's Pod Security level lets the server ask for, when its label says.
  const { data: level } = useNamespaces({ enabled: open, select: (list) => podSecurityLevel(list.find((n) => n.metadata.name === namespace)) });
  const containers = useMemo(() => shellContainers(data), [data]);
  // A debug container can't join the processes of a container that isn't running (one that crash-loops
  // between runs), and is never started again: then it starts with no target, on the pod's network.
  const preferred = (container && containers.some((c) => c.name === container) ? container : undefined) ?? shellContainer(data) ?? containers[0]?.name ?? "";
  const initialTarget = containers.some((c) => c.name === preferred && c.running) ? preferred : "";

  const [choice, setChoice] = useState<string>(DEBUG_IMAGES[0].image);
  const [other, setOther] = useState("");
  const [picked, setPicked] = useState<string>();
  const target = picked ?? initialTarget;
  const image = choice === OTHER ? other.trim() : choice;
  const imageOk = IMAGE_REF.test(image);
  const reuse = data ? runningDebugger(data, target, image) : undefined;
  const targetDown = !!target && containers.some((c) => c.name === target && !c.running);
  // One added that can't read the target's files, said while it starts.
  const [addedCantRead, setAddedCantRead] = useState<string>();
  // A debugger without root and SYS_PTRACE sees the target's processes but not its files, unless it runs as the target's user.
  const cantRead = addedCantRead ?? (reuse && target && !debuggerReadsTargetFiles(data, reuse) ? reuse : undefined);
  const willRead = !target || !!reuse || debuggerWouldReadTargetFiles(data, target, level);

  const { notices } = useGuard(useMemo(() => (data ? { objects: [data] } : {}), [data]));
  const { copied, copy } = useCopyToClipboard(2000);
  const cluster = useAppStore((s) => s.currentContext) || undefined;
  const words = kubectlDebugArgs(namespace, pod, image || DEBUG_IMAGES[0].image, target, isWindows ? "powershell" : "posix", { level, pod: data }, cluster);
  const command = words.join(" ");

  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState<{ name: string; reason?: string }>();
  const [error, setError] = useState<{ reason: string; hint?: string }>();
  const abort = useRef<AbortController | null>(null);
  // Closing while it starts stops waiting; the container may still start in the pod.
  useEffect(() => () => abort.current?.abort(), []);
  const close = () => {
    abort.current?.abort();
    setBusy(false);
    onClose();
  };

  const start = async () => {
    if (!imageOk || busy) return;
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBusy(true);
    setError(undefined);
    setWaiting(undefined);
    setAddedCantRead(undefined);
    try {
      let reads: boolean | undefined;
      const name = await debugContainerFor(namespace, pod, target, ctrl.signal, undefined, {
        image,
        timeoutMs: START_TIMEOUT_MS,
        onWait: (n, reason) => { if (!ctrl.signal.aborted) setWaiting({ name: n, reason }); },
        onAdded: (n, r) => {
          reads = r;
          if (target && !r && !ctrl.signal.aborted) setAddedCantRead(n);
        },
        onReused: (_n, r) => { reads = r; },
      });
      // Again as the dialog closes, since its shell opens in the dock.
      warnDebuggerCantRead(name, target, reads !== false);
      useTerminalStore.getState().requestPodExec(namespace, pod, name);
      onClose();
    } catch (e: unknown) {
      if (!ctrl.signal.aborted) setError(debugFailure(e));
    } finally {
      if (!ctrl.signal.aborted) {
        setBusy(false);
        setWaiting(undefined);
      }
    }
  };

  return (
    <Dialog open={open} onClose={close} title={t("debugDialog.title", { pod })} description={t("debugDialog.description")} size="lg" preventBackdropClose={busy}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
      >
        <fieldset className="space-y-1.5">
          <legend className="mb-1.5 text-sm font-medium text-content">{t("debugDialog.image")}</legend>
          {DEBUG_IMAGES.map((p) => (
            <label
              key={p.id}
              className={cn(
                "grid cursor-pointer grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2.5 rounded-md border px-3 py-2 transition-colors",
                choice === p.image ? "border-accent/50 bg-accent-subtle" : "border-border hover:bg-surface-inset",
              )}
            >
              <input type="radio" name={`${id}-image`} value={p.image} checked={choice === p.image} onChange={() => setChoice(p.image)} className="mt-1 accent-accent" />
              <span className="break-all font-mono text-xs text-content">{p.image}</span>
              <span className="col-start-2 text-xs text-content-tertiary">{t(`debugDialog.images.${p.id}`)}</span>
            </label>
          ))}
          <label className={cn("flex items-start gap-2.5 rounded-md border px-3 py-2", choice === OTHER ? "border-accent/50 bg-accent-subtle" : "border-border")}>
            <input type="radio" name={`${id}-image`} value={OTHER} checked={choice === OTHER} onChange={() => setChoice(OTHER)} className="mt-1 accent-accent" />
            <span className="min-w-0 flex-1 space-y-1">
              <span className="block text-xs text-content">{t("debugDialog.otherImage")}</span>
              <input
                type="text"
                value={other}
                onChange={(e) => {
                  setOther(e.target.value);
                  setChoice(OTHER);
                }}
                onFocus={() => setChoice(OTHER)}
                placeholder="registry.example.com/tools:1.2"
                spellCheck={false}
                autoCapitalize="off"
                aria-label={t("debugDialog.otherImageLabel")}
                aria-invalid={choice === OTHER && other.trim() !== "" && !imageOk}
                className="kg-input w-full font-mono text-xs"
              />
              {choice === OTHER && other.trim() !== "" && !imageOk && <span className="block text-xs text-status-error">{t("debugDialog.badImage")}</span>}
            </span>
          </label>
        </fieldset>

        <div className="space-y-1.5">
          <label htmlFor={`${id}-target`} className="block text-sm font-medium text-content">{t("debugDialog.target")}</label>
          <Select
            id={`${id}-target`}
            value={target}
            onChange={setPicked}
            wrapperClassName="flex"
            className="w-full"
            options={[
              ...containers.map((c) => ({ value: c.name, label: c.running ? c.name : t("debugDialog.notRunning", { name: c.name }) })),
              { value: "", label: t("debugDialog.noTarget") },
            ]}
          />
          {cantRead ? (
            <p className="text-xs text-status-warning" role={addedCantRead ? "status" : undefined}>{t("debugDialog.cantRead", { name: cantRead, container: target })}</p>
          ) : !willRead ? (
            <p className="text-xs text-status-warning">{t("debugDialog.targetHintNoFiles", { container: target, level })}</p>
          ) : (
            <p className="text-xs text-content-tertiary">
              {target ? t("debugDialog.targetHint", { container: target, root: TARGET_ROOT }) : t("debugDialog.noTargetHint")}
            </p>
          )}
          {targetDown && <p className="text-xs text-status-warning">{t("debugDialog.targetDown", { container: target })}</p>}
        </div>

        <div className="space-y-1">
          <p className="text-xs text-content-tertiary">{t("debugDialog.kubectl")}</p>
          <div className="flex items-start gap-2 rounded-md bg-surface-inset px-3 py-2">
            {/* Lines break between the words a shell reads, and inside one only when it is wider than the box. */}
            <code className="min-w-0 flex-1 font-mono text-xs text-content-secondary">
              {words.map((w, i) => (
                <Fragment key={i}>
                  {i > 0 && " "}
                  <span className="inline-block max-w-full break-all">{w}</span>
                </Fragment>
              ))}
            </code>
            <button
              type="button"
              onClick={() => void copy(command)}
              className="shrink-0 rounded p-0.5 text-content-tertiary hover:text-content focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
              aria-label={copied ? t("debugDialog.copied") : t("debugDialog.copy")}
            >
              {copied ? <Check className="size-3.5 text-status-success" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
            </button>
          </div>
          {level === "restricted" ? (
            <p className="text-xs text-content-tertiary">
              <KeepFlags text={t(isWindows ? "debugDialog.kubectlRestrictedPowerShell" : "debugDialog.kubectlRestricted", { user: String(restrictedDebugUser(data, target).runAsUser) })} />
            </p>
          ) : level === "baseline" ? (
            target && <p className="text-xs text-content-tertiary"><KeepFlags text={t("debugDialog.kubectlBaseline")} /></p>
          ) : (
            target && <p className="text-xs text-content-tertiary"><KeepFlags text={t(isWindows ? "debugDialog.kubectlAsksLessPowerShell" : "debugDialog.kubectlAsksLess")} /></p>
          )}
        </div>

        <p className="text-xs text-content-tertiary">{reuse ? t("debugDialog.reuse", { name: reuse }) : t("debugDialog.stays")}</p>
        {waiting && (
          <p className="flex items-center gap-2 text-xs text-content-secondary" role="status">
            <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
            {waiting.reason ? t("debugDialog.waitingFor", { name: waiting.name, reason: waiting.reason }) : t("debugDialog.added", { name: waiting.name })}
          </p>
        )}
        <GuardNotices notices={notices} />
        {loadError && <p role="alert" className="text-sm text-status-error">{loadError.message}</p>}
        {error && (
          <div role="alert" className="space-y-1">
            <p className="break-words text-sm text-status-error">{t("noShell.debugFailed", { reason: error.reason })}</p>
            {error.hint && <p className="text-xs text-content-secondary">{error.hint}</p>}
          </div>
        )}

        <Dialog.Footer>
          <Button onClick={close}>{t("common.cancel")}</Button>
          <Button type="submit" variant="primary" disabled={!imageOk || busy || !data} iconLeft={busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Bug className="size-3.5" aria-hidden />}>
            {busy ? t("debugDialog.starting") : reuse ? t("debugDialog.openShell") : t("debugDialog.start")}
          </Button>
        </Dialog.Footer>
      </form>
    </Dialog>
  );
});
