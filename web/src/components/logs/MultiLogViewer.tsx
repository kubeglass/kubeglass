// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A pod's Logs tab. Its containers are merged in one viewer by default,
 * each line tagged with its container, with the viewer's full toolbar; on a
 * wide screen they can also sit side by side or stacked, a viewer each,
 * which helps when a sidecar and the app answer each other.
 */
import { useQuery } from "@tanstack/react-query";
import { Columns2, Merge, Plus, Rows2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router";

import { EmptyState } from "@/components/shared/EmptyState";
import { DropdownMenu } from "@/components/ui/DropdownMenu";
import { t } from "@/i18n";
import { apiClient, ApiError, P } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useTerminalStore } from "@/stores/terminalStore";

import { type LogPod, podContainers } from "./log-model";
import { LogsSkeleton } from "./LogsSkeleton";
import { LogViewer } from "./LogViewer";
import { OpenInDock } from "./OpenInDock";
import { useLogAddress } from "./useLogAddress";

interface MultiLogViewerProps {
  namespace: string;
  podName: string;
}

type Layout = "merged" | "horizontal" | "vertical";

/** Most of the screen, at least 400 px. */
const VIEWER_HEIGHT = "h-[max(400px,calc(100dvh-17rem))]";

const isNotFound = (err: unknown) => err instanceof ApiError && err.status === 404;

export function MultiLogViewer({ namespace, podName }: MultiLogViewerProps) {
  const [searchParams] = useSearchParams();
  // The merged view keeps its container, range and filter in the address.
  const address = useLogAddress();
  const [layout, setLayout] = useState<Layout>("merged");
  // null until the reader adds or closes a pane; until then the first two containers.
  const [chosenPanes, setChosenPanes] = useState<string[] | null>(null);

  // The pod, again every 10 s, so a restart switches the run the logs read,
  // until it is gone.
  const { data: pod, isLoading, error } = useQuery({
    queryKey: ["pod-detail", namespace, podName],
    queryFn: async () => {
      const res = await apiClient.get<{ data?: LogPod }>(`/api/v1/namespaces/${P(namespace)}/pods/${P(podName)}`);
      return res?.data ?? (res as unknown as LogPod | undefined) ?? null;
    },
    enabled: !!namespace && !!podName,
    refetchInterval: (query) => (isNotFound(query.state.error) ? false : 10_000),
  });
  // Deleted while its logs are open: they stay, saying the pod is gone.
  const gonePods = useMemo(() => (pod && isNotFound(error) ? [podName] : undefined), [pod, error, podName]);
  const pods = useMemo(() => (pod ? [pod] : []), [pod]);
  const containers = useMemo(() => podContainers(pods).names, [pods]);
  const panes = chosenPanes ?? containers.slice(0, 2);

  if (isLoading) return <LogsSkeleton label={t("multiLog.loadingContainerInfo")} />;
  if (!pod) {
    return <EmptyState title={t("multiLog.podUnavailable")} description={t("multiLog.podUnavailableBody", { name: podName })} compact />;
  }

  const linkProps = {
    namespace,
    pods,
    gonePods,
    previous: searchParams.get("previous") === "1",
    at: searchParams.get("at"),
    since: searchParams.get("since"),
  };
  // A link may name a container (?container=, from a problem banner).
  const linked = searchParams.get("container");

  const layoutSwitch = containers.length > 1 && (
    <div className="hidden items-center gap-px rounded-md bg-surface-inset p-px md:flex" role="group" aria-label={t("multiLog.layout")}>
      {([
        ["merged", Merge, t("multiLog.mergedInterleaved")],
        ["horizontal", Columns2, t("multiLog.sideBySide")],
        ["vertical", Rows2, t("multiLog.stacked")],
      ] as const).map(([value, Icon, name]) => (
        <button
          key={value}
          type="button"
          onClick={() => setLayout(value)}
          aria-pressed={layout === value}
          aria-label={name}
          title={name}
          className={cn("flex h-6 w-7 items-center justify-center rounded-[5px]", layout === value ? "bg-surface-elevated text-content shadow-sm" : "text-content-tertiary hover:text-content-secondary")}
        >
          <Icon className="size-3.5" aria-hidden="true" />
        </button>
      ))}
    </div>
  );

  const shownContainer = linked && containers.includes(linked) ? linked : undefined;
  const openInDock = <OpenInDock onOpen={() => useTerminalStore.getState().requestPodLogs(namespace, podName, shownContainer)} />;

  if (layout === "merged" || containers.length <= 1) {
    return (
      <div className={VIEWER_HEIGHT}>
        <LogViewer {...linkProps} container={shownContainer} address={address} toolbarExtra={<>{layoutSwitch}{openInDock}</>} />
      </div>
    );
  }

  const addable = containers.filter((c) => !panes.includes(c));
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {layoutSwitch}
        {/* A menu: Escape and a click outside close it, and the focus goes back to the button. */}
        {addable.length > 0 && (
          <DropdownMenu
            trigger={
              <button type="button" className="kg-btn h-7 gap-1 px-2 text-xs">
                <Plus className="size-3.5" aria-hidden="true" />{t("multiLog.addContainer")}
              </button>
            }
            items={addable.map((name) => ({ label: name, onClick: () => setChosenPanes([...panes, name]) }))}
            align="start"
            className="min-w-[160px]"
          />
        )}
        <span className="ml-auto text-xs text-content-secondary">{t("multiLog.ofContainers", { count: panes.length, count2: containers.length })}</span>
        {openInDock}
      </div>
      <div className={cn("gap-3", layout === "horizontal" ? "flex h-[max(400px,calc(100dvh-20rem))]" : "flex flex-col")}>
        {panes.map((name) => (
          <div key={name} className={layout === "horizontal" ? "min-w-0 flex-1" : "h-[400px]"}>
            <LogViewer
              {...linkProps}
              container={name}
              lockContainer
              toolbarExtra={panes.length > 1 && (
                <button
                  type="button"
                  onClick={() => setChosenPanes(panes.filter((p) => p !== name))}
                  className="kg-btn-ghost flex size-7 items-center justify-center rounded-md"
                  aria-label={t("multiLog.closeLogs", { containerName: name })}
                  title={t("multiLog.closeLogs", { containerName: name })}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              )}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
