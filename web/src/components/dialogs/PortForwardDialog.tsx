// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Dialog for starting and stopping port forwards to a Pod, a Service or a
 * ready pod of a workload, with open-in-browser and copy-URL controls for
 * each running forward.
 */
import { useQueryClient } from "@tanstack/react-query";
import { Check, Copy, ExternalLink, Loader2, Plug, Unplug } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { kubeToast } from "@/components/notifications/Toast";
import { Button, Select } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import {
  forwardsToWorkload,
  type ForwardTarget,
  NoReadyPodError,
  pagePort,
  PORT_FORWARDS_PATH,
  portForwardURL,
  startPortForward,
  stopPortForward,
  suggestLocalPort,
  useForwardWorkloads,
  usePortForwards,
} from "@/hooks/operations/usePortForwards";
import { t } from "@/i18n";
import { ApiError } from "@/lib/api";
import { writeClipboard } from "@/lib/clipboard";
import { isAbortError } from "@/lib/log-utils";
import { cn } from "@/lib/utils";

/**
 * What to say at the Local port field when the server couldn't open the
 * port on this computer; undefined for other errors.
 */
function localPortProblem(err: unknown, port: number, usedPorts: readonly number[]): string | undefined {
  if (!(err instanceof ApiError)) return undefined;
  switch (err.errorCode) {
    case "local_port_in_use": {
      // The server names the loopback address another program holds it on.
      const address = (err.body as { address?: unknown } | null)?.address;
      return typeof address === "string" && address
        ? t("portForward.localPortInUseOn", { port: String(port), address })
        : t("portForward.localPortInUse", { port: String(port) });
    }
    case "local_port_is_kubeglass": return t("portForward.localPortIsKubeGlass", { port: String(port) });
    case "local_port_not_allowed":
      return port < 1024 ? t("portForward.localPortNeedsAdmin", { port: String(port), suggestion: String(suggestLocalPort(port, usedPorts)) }) : err.serverMessage;
    case "local_port_unavailable": return err.serverMessage;
    default: return undefined;
  }
}

interface PortForwardDialogProps {
  open: boolean;
  onClose: () => void;
  /** What to forward to, from portForwardTarget. */
  target: ForwardTarget;
}

/**
 * Port-forward dialog for a single Pod, Service or workload.
 *
 * Renders a modal overlay with port selection, a "Start Forward"
 * button, and a live list of active forwards for the resource.
 */
export function PortForwardDialog({ open, onClose, target }: PortForwardDialogProps) {
  const { kind: resourceKind, name: resourceName, namespace, ports, kindName, selector } = target;
  const queryClient = useQueryClient();
  const allForwards = usePortForwards();
  const workloads = useForwardWorkloads();
  const usedPorts = useMemo(() => {
    const ports = allForwards.map((f) => f.localPort);
    const own = pagePort();
    return own ? [...ports, own] : ports;
  }, [allForwards]);
  const [selectedPort, setSelectedPort] = useState<number>(
    ports[0]?.port ?? 80
  );
  const [localPort, setLocalPort] = useState<string>(
    () => String(suggestLocalPort(ports[0]?.port ?? 80, usedPorts))
  );
  const [starting, setStarting] = useState(false);
  const [localPortError, setLocalPortError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  // One start at a time, for the field's Enter as for the button: two keydowns can land before the button turns off.
  const startingRef = useRef(false);
  const localPortRef = useRef<HTMLInputElement>(null);

  // Clean up copy timer and abort pending requests on unmount / close
  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      abortControllerRef.current?.abort();
    };
  }, []);

  // Abort pending request when dialog closes
  useEffect(() => {
    if (!open) {
      abortControllerRef.current?.abort();
    }
  }, [open]);

  const activeForwards = allForwards.filter((f) => f.namespace === namespace && (
    resourceKind === "service" ? f.service === resourceName
      : resourceKind === "workload" ? forwardsToWorkload(f, resourceName, workloads)
        : f.pod === resourceName && !f.service));
  const lowPort = selectedPort > 0 && selectedPort < 1024 && localPort === String(suggestLocalPort(selectedPort, usedPorts));

  const handleStart = useCallback(async () => {
    if (startingRef.current) return;
    // Whole numbers only: a number field takes "8e3" and "80.5", which this cut to 8 and 80.
    if (!Number.isInteger(selectedPort) || selectedPort < 1 || selectedPort > 65535) {
      kubeToast.error(t("portForward.portRange"));
      return;
    }
    const local = /^\d+$/.test(localPort.trim()) ? Number(localPort) : NaN;
    if (isNaN(local) || local < 1 || local > 65535) {
      setLocalPortError(t("portForward.portRange"));
      kubeToast.error(t("portForward.invalidLocalPortNumber"));
      return;
    }
    setLocalPortError(null);
    const controller = new AbortController();
    abortControllerRef.current = controller;
    startingRef.current = true;
    setStarting(true);
    try {
      const fwd = await startPortForward(queryClient, {
        kind: resourceKind, namespace, name: resourceName, remotePort: selectedPort, localPort: local, selector,
      }, controller.signal);
      const started = fwd?.localPort ?? local;
      const url = portForwardURL({ localPort: started });
      kubeToast.action(
        t("portForward.portForwardStartedLocalhost", { local: String(started), resourceName, selectedPort: String(selectedPort) }),
        t("portForward.open"),
        () => window.open(url, "_blank", "noopener,noreferrer"),
      );
      // Another forward from here needs another local port.
      setLocalPort(String(suggestLocalPort(selectedPort, [...usedPorts, started])));
    } catch (err) {
      // Closing the dialog while it starts aborts it: the user's cancel, not a failure.
      if (controller.signal.aborted || isAbortError(err)) return;
      const problem = localPortProblem(err, local, usedPorts);
      if (problem) {
        // This computer won't open the port: say so at the field.
        setLocalPortError(problem);
        localPortRef.current?.focus();
      } else if (err instanceof NoReadyPodError) {
        kubeToast.error(t("portForward.noReadyPod", { name: resourceName }));
      } else {
        kubeToast.apiError(t("portForward.failedToStartPort"), err);
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        startingRef.current = false;
        setStarting(false);
      }
    }
  }, [localPort, selectedPort, namespace, resourceKind, resourceName, selector, queryClient, usedPorts]);

  const handleStop = useCallback(
    async (fwd: { id: string; localPort: number }) => {
      try {
        await stopPortForward(queryClient, fwd.id);
        kubeToast.success(t("portForward.stoppedForwardOnLocalhost", { localPort: String(fwd.localPort) }));
      } catch (err) {
        kubeToast.apiError(t("portForward.failedToStopForward", { localPort: String(fwd.localPort) }), err);
      }
    },
    [queryClient]
  );

  // It opens on the local port, which Enter starts: the user came to forward,
  // and Close first meant ⇧F then Enter closed it. Dialog's focus trap has
  // focused its first control by now (a child's effect runs first).
  useEffect(() => {
    if (!open) return;
    localPortRef.current?.focus();
    localPortRef.current?.select();
  }, [open]);

  return (
    // Dialog renders into <body> over the whole page, the dock included, and takes Esc.
    <Dialog open={open} onClose={onClose} title={t("portForward.portForward")} size="md">
      <div className="space-y-4">
        {/* Resource info */}
        <div className="flex items-center gap-3 p-3 rounded-lg bg-surface-inset border border-border">
          <span className="text-xs font-medium text-content-tertiary px-1.5 py-0.5 rounded bg-surface border border-border">
            {/* i18n-ignore: Kubernetes kind names */}
            {kindName ?? (resourceKind === "service" ? "Service" : "Pod")}
          </span>
          <div className="min-w-0">
            <div className="text-xs font-medium text-content truncate">
              {resourceName}
            </div>
            <div className="text-xs text-content-tertiary">{namespace}</div>
          </div>
        </div>
        {resourceKind === "workload" && (
          <p className="text-xs text-content-tertiary">{t("portForward.workloadNote")}</p>
        )}

        {/* Port selection */}
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block text-xs text-content-tertiary">
              {t("portForward.remotePort")}
              {ports.length > 0 ? (
                <Select
                  value={String(selectedPort)}
                  onChange={(v) => {
                    const p = Number(v);
                    setSelectedPort(p);
                    setLocalPort(String(suggestLocalPort(p, usedPorts)));
                    setLocalPortError(null);
                  }}
                  className="w-full mt-1"
                  aria-label={t("portForward.remotePort")}
                  options={ports.map((p) => ({
                    value: String(p.port),
                    label: /* i18n-ignore */ `${p.port}${p.name ? ` (${p.name})` : ""}${p.protocol ? ` / ${p.protocol}` : ""}`,
                  }))}
                />
              ) : (
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={selectedPort}
                  onChange={(e) => {
                    const p = Number(e.target.value);
                    setSelectedPort(p);
                    if (p >= 1 && p <= 65535) setLocalPort(String(suggestLocalPort(p, usedPorts)));
                  }}
                  className="kg-input w-full mt-1"
                />
              )}
            </label>
            <label className="block text-xs text-content-tertiary">
              {t("portForward.localPort")}
              <input
                ref={localPortRef}
                type="number"
                min={1}
                max={65535}
                value={localPort}
                onChange={(e) => { setLocalPort(e.target.value); setLocalPortError(null); }}
                className="kg-input w-full mt-1"
                onKeyDown={(e) => { if (e.key === "Enter") void handleStart(); }}
                aria-invalid={!!localPortError}
                aria-describedby={localPortError ? "local-port-error" : lowPort ? "local-port-hint" : undefined}
              />
              {localPortError && (
                <p id="local-port-error" className="text-xs text-status-error mt-1" role="alert">
                  {localPortError}
                </p>
              )}
            </label>
          </div>
          {lowPort && !localPortError && (
            <p id="local-port-hint" className="text-xs text-content-tertiary">
              {t("portForward.lowPortHint", { remote: String(selectedPort), local: localPort })}
            </p>
          )}

          <Button
            onClick={() => void handleStart()}
            disabled={starting}
            size="xs"
            className={cn(
              "w-full bg-accent text-accent-contrast hover:bg-accent/90 justify-center",
              starting && "opacity-70 pointer-events-none"
            )}
          >
            {starting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Plug className="w-3.5 h-3.5" />
            )}
            {starting ? t("portForward.starting") : t("portForward.startForward")}
          </Button>
        </div>

        {/* Active forwards */}
        {activeForwards.length > 0 && (
          <div className="space-y-2">
            <h4 className="text-xs font-medium text-content-tertiary">
              {t("portForward.activeForwards")}
            </h4>
            <div className="space-y-1.5">
              {activeForwards.map((fwd) => (
                <div
                  key={fwd.id}
                  className="flex items-center justify-between p-2.5 rounded-lg bg-status-success-muted border border-status-success-muted"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="w-1.5 h-1.5 rounded-full bg-status-success shrink-0" />
                    <span className="text-xs font-mono text-content truncate">{/* i18n-ignore */}
                      localhost:{fwd.localPort}{" "}
                      <span className="text-content-tertiary">→</span>{" "}
                      {fwd.service ?? fwd.pod}:{fwd.servicePort ?? fwd.remotePort}
                    </span>
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0 ml-2">
                    <button
                      onClick={() => window.open(portForwardURL(fwd), "_blank", "noopener,noreferrer")}
                      className="text-accent hover:text-accent/80 transition-colors cursor-pointer p-1 rounded"
                      title={t("portForward.openInBrowser")}
                      aria-label={t("portForward.openInBrowser")}
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => {
                        writeClipboard(portForwardURL(fwd)).then(() => {
                          setCopiedId(fwd.id);
                          if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                          copyTimerRef.current = setTimeout(() => {
                            setCopiedId(null);
                            copyTimerRef.current = null;
                          }, 2000);
                        }, () => kubeToast.error(t("portForwards.copyFailed")));
                      }}
                      className="text-content-secondary hover:text-content transition-colors cursor-pointer p-1 rounded"
                      title={t("portForward.copyUrl")}
                      aria-label={t("portForward.copyUrl")}
                    >
                      {copiedId === fwd.id ? <Check className="w-3.5 h-3.5 text-status-success" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                    <button
                      onClick={() => void handleStop(fwd)}
                      className="text-status-error hover:text-status-error/80 transition-colors cursor-pointer p-1 rounded"
                      title={t("portForward.stopForward")}
                      aria-label={t("portForward.stopForward")}
                    >
                      <Unplug className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <Link to={PORT_FORWARDS_PATH} onClick={onClose} className="block text-xs text-content-link hover:underline">
          {t("portForward.allForwards")}
        </Link>
      </div>
    </Dialog>
  );
}
