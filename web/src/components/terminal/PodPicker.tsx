// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * PodPicker - Searchable pod selector for dock tabs.
 *
 * For a shell: running pods in the active namespace, with recent picks and
 * a cluster selector; a pod with several containers opens in its default
 * one (the kubectl.kubernetes.io/default-container annotation) or offers
 * them. For logs: every pod with a container that has run, on the cluster
 * the app shows; a pod opens with all its containers, or one of them.
 */
import { useQuery } from "@tanstack/react-query";
import { Clock, Globe, Search, X } from "lucide-react";
import { useId, useState } from "react";

import { Select } from "@/components/ui";
import { useContexts, usePods } from "@/hooks/kube-query";
import { useEscapeWithin } from "@/hooks/useEscapeWithin";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { useOnChange } from "@/hooks/useOnChange";
import { t } from "@/i18n";
import { stateText } from "@/kinds/status";
import { apiClient, P } from "@/lib/api";
import { formatDate } from "@/lib/date-format";
import { HOLDS_NO_CHANGE } from "@/lib/key-scope";
import { DEFAULT_CONTAINER_ANNOTATION, shellContainer } from "@/lib/terminal/dock";
import { cn } from "@/lib/utils";
import { useTerminalStore } from "@/stores/terminalStore";
import type { APIEnvelope } from "@/types/core";
interface PodResource {
  metadata?: { name?: string; namespace?: string; creationTimestamp?: string; annotations?: Record<string, string> };
  spec?: { containers?: Array<{ name: string }> };
  status?: { phase?: string; containerStatuses?: Array<{ name: string; ready?: boolean }> };
}

interface PodPickerProps {
  visible: boolean;
  onClose: () => void;
  onSelectPod: (pod: PodResource, containerName?: string, clusterContext?: string) => void;
  namespace?: string;
  /** A shell in the pod (the default), or its logs. */
  purpose?: "shell" | "logs";
}

export function PodPicker({ visible, onClose, onSelectPod, namespace, purpose = "shell" }: PodPickerProps) {
  const forLogs = purpose === "logs";
  const [podFilter, setPodFilter] = useState("");
  const [selectedCluster, setSelectedCluster] = useState("");
  const titleId = useId();
  const descriptionId = useId();
  // Over the dock only, not the page: the page above it stays in use.
  const trapRef = useFocusTrap<HTMLDivElement>(visible, { modal: false });
  const recentConnections = useTerminalStore((s) => s.recentConnections);

  // Fetch available cluster contexts
  const { data: contexts } = useContexts({ enabled: visible });

  const { data: defaultPods } = usePods(namespace ?? "all");

  // Fetch pods from a non-default cluster when one is selected: the
  // request names it (X-KubeGlass-Cluster; the server reads ?cluster= on
  // sockets only).
  const { data: clusterPods } = useQuery<PodResource[]>({
    queryKey: ["cluster-pods", selectedCluster, namespace],
    queryFn: async ({ signal }) => {
      const ns = namespace && namespace !== "all" ? namespace : "";
      const path = ns ? `/api/v1/namespaces/${P(ns)}/pods` : "/api/v1/pods";
      const res = await apiClient.get<APIEnvelope<PodResource[]>>(path, { signal, cluster: selectedCluster });
      return res?.data ?? [];
    },
    staleTime: 15_000,
    enabled: visible && selectedCluster !== "",
  });

  const pods = selectedCluster ? clusterPods : defaultPods;

  // Start with a clean filter each time the picker opens.
  useOnChange(visible, (isVisible) => {
    if (!isVisible) return;
    setPodFilter("");
    setSelectedCluster("");
  });

  // Esc from inside it: the page above the dock keeps its own.
  useEscapeWithin(trapRef, visible, onClose);

  const filteredPods = (pods ?? []).filter((p: PodResource) => {
    const name = p.metadata?.name ?? "";
    const pns = p.metadata?.namespace ?? "";
    const q = podFilter.toLowerCase();
    return name.toLowerCase().includes(q) || pns.toLowerCase().includes(q);
  });

  const handleSelectPod = (pod: PodResource, containerName?: string) => {
    const cluster = selectedCluster || contexts?.find((c) => c.isCurrent)?.name || "";
    onSelectPod(pod, containerName, cluster);
  };

  if (!visible) return null;

  const currentContext = contexts?.find((c) => c.isCurrent);
  const namespaceLabel = namespace && namespace !== "all" ? namespace : t("podPicker.allNamespaces");

  return (
    // In a short dock the picker takes the dock's height and its list scrolls, so its title stays in view.
    <div className="absolute inset-0 z-10 flex items-center justify-center p-2">
      <div
        className="absolute inset-0 bg-surface/90 backdrop-blur-sm"
        aria-hidden="true"
        onClick={onClose}
      />
      <div
        ref={trapRef}
        role="dialog"
        aria-labelledby={titleId}
        {...{ [HOLDS_NO_CHANGE]: "" }}
        aria-describedby={descriptionId}
        className="kg-dropdown-surface relative z-10 bg-surface-elevated border border-border rounded-xl shadow-dropdown w-[420px] max-w-[calc(100vw-1.5rem)] max-h-[min(28rem,100%)] flex flex-col animate-fade-in"
      >
        <div className="px-3 py-2.5 border-b border-border bg-surface-secondary/40">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 id={titleId} className="text-sm font-semibold text-content">{forLogs ? t("podPicker.logsTitle") : t("podPicker.connectToPod")}</h2>
              <p id={descriptionId} className="text-xs text-content-tertiary">
                {forLogs ? t("podPicker.logsHint", { namespaceLabel }) : t("podPicker.searchRunningPodsIn", { namespaceLabel })}
              </p>
            </div>
            <button
              onClick={onClose}
              className="text-content-tertiary hover:text-content transition-colors rounded focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:outline-none"
              aria-label={t("podPicker.closePodPicker")}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
        {/* Cluster selector (logs read through the cluster the app shows) */}
        {!forLogs && contexts && contexts.length > 1 && (
          <div className="flex items-center gap-2 px-3 py-2 border-b border-border bg-surface-secondary/50">
            <Globe className="w-3.5 h-3.5 text-content-tertiary shrink-0" />
            <Select
              value={selectedCluster}
              onChange={setSelectedCluster}
              className="flex-1 text-xs"
              aria-label={t("podPicker.selectCluster")}
              placeholder={currentContext ? t("podPicker.current", { name: currentContext.name }) : t("podPicker.currentContext")}
              options={contexts
                .filter((c) => !c.isCurrent)
                .map((c) => ({ value: c.name, label: c.name }))}
            />
          </div>
        )}

        {/* Search input */}
        <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border">
          <Search className="w-4 h-4 text-content-tertiary shrink-0" />
          <input
            type="text"
            value={podFilter}
            onChange={(e) => setPodFilter(e.target.value)}
            placeholder={t("podPicker.searchPodsToExec")}
            aria-label={t("podPicker.searchPods")}
            className="flex-1 bg-transparent text-sm text-content placeholder:text-content-tertiary focus-visible:outline-none"
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {/* Recent connections */}
          {!forLogs && podFilter === "" && selectedCluster === "" && recentConnections.length > 0 && (
            <div className="bg-surface-inset/50 border-b border-border">
              <div className="flex items-center gap-1.5 px-3 py-1.5">
                <Clock className="w-3 h-3 text-content-tertiary" />
                <span className="text-xs font-semibold text-content-tertiary">{t("podPicker.recent")}</span>
              </div>
              {recentConnections.slice(0, 5).map((conn) => (
                <button
                  key={`${conn.clusterContext}/${conn.namespace}/${conn.pod}/${conn.container ?? ''}`}
                  onClick={() => onSelectPod(
                    {
                      metadata: { name: conn.pod, namespace: conn.namespace },
                      spec: { containers: conn.container ? [{ name: conn.container }] : [] },
                      status: { phase: 'Running' },
                    },
                    conn.container,
                    conn.clusterContext,
                  )}
                  className="w-full text-left px-3 py-1.5 flex items-center gap-3 text-sm hover:bg-surface-inset transition-colors cursor-pointer"
                >
                  <div className="w-2 h-2 rounded-full shrink-0 bg-accent/40" />
                  <div className="flex-1 min-w-0">
                    <div className="font-mono text-xs text-content truncate">
                      {conn.pod}{conn.container ? ` / ${conn.container}` : ''}
                    </div>
                    <div className="text-xs text-content-tertiary">
                      {conn.namespace}
                      {conn.clusterContext && <span className="ml-1 text-content-tertiary">@ {conn.clusterContext}</span>}
                    </div>
                  </div>
                  <span className="text-xs text-content-tertiary shrink-0">
                    {formatDate(conn.lastUsed, { short: true })}
                  </span>
                </button>
              ))}
            </div>
          )}
          {filteredPods.length === 0 && podFilter !== "" && (
            <div className="py-8 text-center text-xs text-content-tertiary">{t("podPicker.noRunningPodsFound")}</div>
          )}
          {filteredPods.length === 0 && podFilter === "" && recentConnections.length === 0 && selectedCluster === "" && (
            <div className="py-8 text-center text-xs text-content-tertiary">{t("podPicker.noRunningPodsFound")}</div>
          )}
          {filteredPods.length === 0 && podFilter === "" && selectedCluster !== "" && (
            <div className="py-8 text-center text-xs text-content-tertiary">{t("podPicker.noRunningPodsFound2", { selectedCluster })}</div>
          )}
          {filteredPods.length > 50 && (
            <div className="px-3 py-1.5 text-xs text-content-tertiary bg-surface-inset/50 border-b border-border">
              {t("podPicker.showing50OfResults", { count: filteredPods.length })}
            </div>
          )}
          {filteredPods.slice(0, 50).map((pod: PodResource) => {
            const podName = pod.metadata?.name ?? "";
            const podNs = pod.metadata?.namespace ?? "";
            const phase = pod.status?.phase ?? "Unknown";
            const isRunning = phase === "Running";
            // Logs are there once a container has run, whatever the pod's phase now.
            const usable = forLogs ? phase !== "Pending" : isRunning;
            const containers: string[] = (pod.spec?.containers ?? []).map((c: { name: string }) => c.name);
            const hasMultipleContainers = containers.length > 1;
            const defaultName = pod.metadata?.annotations?.[DEFAULT_CONTAINER_ANNOTATION];
            // The pod itself: all its containers' logs, or a shell in its default one.
            const pickable = forLogs || !hasMultipleContainers || !!shellContainer(pod);
            return (
              <div key={`${podNs}/${podName}`}>
                <button
                  onClick={() => pickable && handleSelectPod(pod)}
                  disabled={!usable}
                  className={cn(
                    "w-full text-left px-3 py-2 flex items-center gap-3 text-sm transition-colors",
                    usable ? "hover:bg-surface-inset cursor-pointer" : "opacity-40 cursor-not-allowed"
                  )}
                >
                  <div className={cn("w-2 h-2 rounded-full shrink-0", isRunning ? "bg-status-success" : "bg-status-warning")} />
                  <div className="flex-1 min-w-0">
                    <div className="font-mono text-xs text-content truncate">{podName}</div>
                    <div className="text-xs text-content-tertiary">{podNs}</div>
                  </div>
                  <span className="text-xs text-content-tertiary">{stateText(phase)}</span>
                  {hasMultipleContainers && usable && (
                    <span className="text-xs bg-accent-muted text-accent px-1.5 py-0.5 rounded-full">
                      {t("podPicker.containers", { count: containers.length })}
                    </span>
                  )}
                </button>
                {/* Multi-container sub-list */}
                {hasMultipleContainers && usable && (
                  <div className="pl-8 pb-1">
                    {containers.map((cName: string) => (
                      <button
                        key={cName}
                        onClick={() => handleSelectPod(pod, cName)}
                        className="w-full flex items-center gap-2 text-left px-3 py-1 text-xs text-content-secondary hover:bg-surface-inset hover:text-accent transition-colors cursor-pointer font-mono"
                      >
                        <span>→ {cName}</span>
                        {cName === defaultName && <span className="font-sans text-xs text-content-tertiary">{t("containerChoice.default")}</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
