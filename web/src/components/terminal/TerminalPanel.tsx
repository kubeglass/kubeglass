// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * TerminalPanel - the dock at the bottom of the window: shells, logs and
 * YAML editors in tabs and split panes, which stay open while the page
 * changes and while the panel is hidden.
 *
 * Manages the tabs, drag-and-drop tab reordering, the pod, node and
 * container pickers, search, and colon command mode (“:q”, “:split”, etc.).
 */
import {
  AlertTriangle,
  Plus, Search,
  Server, TerminalSquare, X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { kubeToast } from "@/components/notifications/Toast";
import { Button } from "@/components/ui";
import { useOnClusterSwitch } from "@/hooks/cluster/useOnClusterSwitch";
import { useClusterInfo, useNodes } from "@/hooks/kube-query";
import { useNodeShellEnabled, useShellsOffReason } from "@/hooks/security/usePermissions";
import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { useTerminalShortcuts } from "@/hooks/ui/useTerminalShortcuts";
import { useEscapeWithin } from "@/hooks/useEscapeWithin";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { useLatest } from "@/hooks/useLatest";
import { t } from "@/i18n";
import { apiClient, P } from "@/lib/api";
import { dockKeyHint } from "@/lib/extension-keys";
import { HOLDS_NO_CHANGE, OWN_KEYS } from "@/lib/key-scope";
import { useKeyView } from "@/lib/key-views";
import { shellContainer, shellContainers, type ShellPod } from "@/lib/terminal/dock";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { listenForNewTab, newTabWasAsked, newTerminalSessionId, terminalClearCallbacks, terminalInputCallbacks, terminalSearchToggles, useDockSessions, useTerminalStore } from "@/stores/terminalStore";
import type { TerminalType } from "@/types/terminal";

import { ColonCommands } from "./ColonCommands";
import { ContainerList, type ContainerOption } from "./ContainerChoice";
import { closeDockTab } from "./dockTabs";
import { PodPicker } from "./PodPicker";
import { QuickCommandsBar } from "./QuickCommandsBar";
import { TerminalPaneContainer } from "./TerminalPaneContainer";
import { clampPanelHeight, maxPanelHeight, MIN_PANEL_HEIGHT } from "./terminalSizes";
import { TerminalStatusBar } from "./TerminalStatusBar";
import { TerminalToolbar } from "./TerminalToolbar";
import { TerminalTypePicker } from "./TerminalTypePicker";
export function TerminalPanel() {
  // The new tab key on this platform; elsewhere than a Mac the browser keeps Ctrl+T.
  const newTabKey = dockKeyHint("newTab")?.label;
  const sessions = useDockSessions();
  const activeSessionId = useTerminalStore((s) => s.activeSessionId);
  const layout = useTerminalStore((s) => s.layout);
  const panelHeight = useTerminalStore((s) => s.panelHeight);
  const setPanelHeight = useTerminalStore((s) => s.setPanelHeight);
  const isFullscreen = useTerminalStore((s) => s.isFullscreen);
  const setFullscreen = useTerminalStore((s) => s.setFullscreen);
  const isPanelOpen = useTerminalStore((s) => s.isPanelOpen);
  const addSession = useTerminalStore((s) => s.addSession);
  const focusedPaneId = useTerminalStore((s) => s.focusedPaneId);
  const pendingExecRequest = useTerminalStore((s) => s.pendingExecRequest);
  const clearPendingExec = useTerminalStore((s) => s.clearPendingExec);
  const requestPodLogs = useTerminalStore((s) => s.requestPodLogs);
  // Hidden, the panel stays mounted, so its shells and streams go on.
  const shown = isPanelOpen || isFullscreen;
  // Shown, its keys are in the shortcut list (?) with the page's.
  useKeyView("terminal", shown);

  const currentNamespace = useAppStore((s) => s.currentNamespace);

  const [isDragging, setIsDragging] = useState(false);
  // "asked" (+, the new tab key) is a dialog with the focus; "offered" (an empty panel) leaves the focus alone.
  // The new tab key that opened the dock asks before it was loaded.
  const [typePicker, setTypePicker] = useState<"asked" | "offered" | null>(() => (newTabWasAsked() ? "asked" : null));
  const showTypePicker = typePicker !== null;
  // What the pod picker opens: a shell, or the pod's logs.
  const [podPicker, setPodPicker] = useState<"shell" | "logs" | null>(null);
  const showPodPicker = podPicker !== null;
  const [showNodePicker, setShowNodePicker] = useState(false);
  const [showQuickCmds, setShowQuickCmds] = useState(false);
  const [showColonCmds, setShowColonCmds] = useState(false);
  const [nodeFilter, setNodeFilter] = useState("");
  const [nodeShellLoading, setNodeShellLoading] = useState<string | null>(null);
  const nodeShellEnabled = useNodeShellEnabled();
  // A read-only cluster opens no shells, as its pages have no Shell tab.
  const shellsOff = useShellsOffReason();
  const shellsOffRef = useLatest(shellsOff);
  const [containerPickerPod, setContainerPickerPod] = useState<{ namespace: string; pod: string; containers: ContainerOption[] } | null>(null);
  // Its pod is the cluster's it opened on: picked after a switch, the shell
  // would open on the pod of that name in the other one.
  useOnClusterSwitch(containerPickerPod !== null, () => setContainerPickerPod(null));
  const isMobile = useIsMobile();
  const resizing = useRef(false);
  const startY = useRef(0);
  const startH = useRef(0);
  // The exec request handled last. Each request is a new object, so this
  // tells React's second run of an effect (StrictMode, in development) from
  // a new request for the same container.
  const handledExecRef = useRef<typeof pendingExecRequest>(null);
  const prevHeightRef = useRef(300);
  // The pickers cover the dock only, not the page above it.
  const containerPickerRef = useFocusTrap<HTMLDivElement>(containerPickerPod !== null, { modal: false });
  const nodePickerRef = useFocusTrap<HTMLDivElement>(showNodePicker, { modal: false });
  const panelHeightRef = useLatest(panelHeight);

  const ns = currentNamespace === "all" ? undefined : currentNamespace;
  const { data: nodes } = useNodes();
  const { data: clusterInfo } = useClusterInfo();
  // Off unless KubeGlass was started with --local-shell.
  const localShellEnabled = clusterInfo?.localShellEnabled ?? false;
  const localShellOff = clusterInfo?.localShellOff;

  const filteredNodes = (nodes ?? []).filter((n: { metadata?: { name?: string } }) => {
    const name = n.metadata?.name ?? "";
    return name.toLowerCase().includes(nodeFilter.toLowerCase());
  });

  useTerminalShortcuts({
    enabled: shown,
    onNewTerminal: () => { setTypePicker("asked"); },
    onCloseTerminal: (id) => handleCloseTerminal(id),
    onColonCommand: () => { setShowColonCmds((v) => !v); },
    onQuickCommands: () => { setShowQuickCmds((v) => !v); },
    onSearch: () => {
      // Trigger search on focused terminal
      const targetId = layout === "tabs" ? activeSessionId : focusedPaneId;
      if (targetId) {
        const toggle = terminalSearchToggles[targetId];
        if (toggle) {
          toggle();
        }
      }
    },
    onClear: () => {
      const targetId = layout === "tabs" ? activeSessionId : focusedPaneId;
      if (targetId) {
        const cb = terminalClearCallbacks[targetId];
        if (cb) cb();
      }
    },
  });

  // On mobile, auto-fullscreen the terminal since a split view is impractical.
  useEffect(() => {
    if (isMobile && isPanelOpen && !isFullscreen) {
      setFullscreen(true);
    }
  }, [isMobile, isPanelOpen, isFullscreen, setFullscreen]);

  // The new tab key from anywhere on the page.
  useEffect(() => listenForNewTab(() => setTypePicker("asked")), []);

  const startDrag = useCallback(
    (clientY: number) => {
      resizing.current = true;
      setIsDragging(true);
      startY.current = clientY;
      startH.current = panelHeightRef.current;

      const handleMove = (ev: MouseEvent | TouchEvent) => {
        if (!resizing.current) return;
        ev.preventDefault();
        const y = "touches" in ev ? ev.touches[0]!.clientY : ev.clientY;
        const diff = startY.current - y;
        setPanelHeight(clampPanelHeight(startH.current + diff));
      };

      const handleUp = () => {
        resizing.current = false;
        setIsDragging(false);
        document.removeEventListener("mousemove", handleMove);
        document.removeEventListener("mouseup", handleUp);
        document.removeEventListener("touchmove", handleMove);
        document.removeEventListener("touchend", handleUp);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
      };

      document.body.style.userSelect = "none";
      document.body.style.cursor = "row-resize";
      document.addEventListener("mousemove", handleMove, { passive: false });
      document.addEventListener("mouseup", handleUp);
      document.addEventListener("touchmove", handleMove, { passive: false });
      document.addEventListener("touchend", handleUp);
    },
    [panelHeightRef, setPanelHeight]
  );

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      startDrag(e.clientY);
    },
    [startDrag]
  );

  const handleTouchStart = useCallback(
    (e: React.TouchEvent) => {
      e.preventDefault();
      startDrag(e.touches[0]!.clientY);
    },
    [startDrag]
  );

  /** Double-click toggles between current height and 50% viewport. */
  const handleDoubleClick = useCallback(() => {
    const halfScreen = Math.round(window.innerHeight * 0.5);
    const isNearHalf = Math.abs(panelHeight - halfScreen) < 40;
    if (isNearHalf) {
      // Snap back to saved previous height (or default 300)
      setPanelHeight(clampPanelHeight(prevHeightRef.current));
    } else {
      prevHeightRef.current = panelHeight;
      setPanelHeight(clampPanelHeight(halfScreen));
    }
  }, [panelHeight, setPanelHeight]);

  const handleNewTerminal = () => {
    setTypePicker("asked");
  };

  // Closing the chooser with the focus in it leaves the focus on the empty dock's New tab, not on the page's body.
  const emptyNewTabRef = useRef<HTMLButtonElement>(null);
  const closeTypePicker = useCallback(() => {
    setTypePicker(null);
    requestAnimationFrame(() => {
      const el = document.activeElement;
      if (!el || el === document.body || !el.isConnected) emptyNewTabRef.current?.focus();
    });
  }, []);

  const handleSelectType = (type: TerminalType) => {
    setTypePicker(null);
    if (type === "pod-logs") {
      setPodPicker("logs");
      return;
    }
    if (shellsOff) return;
    if (type === 'pod-exec') {
      setPodPicker("shell");
    } else if (type === 'node-shell') {
      setShowNodePicker(true);
      setNodeFilter("");
    } else if (type === 'local-shell') {
      handleCreateLocalShell();
    }
  };

  const handleCreateLocalShell = () => {
    const id = newTerminalSessionId();
    addSession({
      id,
      label: t("terminalPanel.localShell"),
      type: 'local-shell',
    });
  };

  const handleSelectNode = async (nodeName: string) => {
    setNodeShellLoading(nodeName);
    try {
      const res = await apiClient.post<{ data: { podName: string; namespace: string; containerName: string } }>(`/api/v1/nodes/${nodeName}/shell`);
      const { podName, namespace, containerName } = res?.data ?? { podName: '', namespace: '', containerName: '' };
      addSession({
        id: newTerminalSessionId(),
        label: /* i18n-ignore */ `shell: ${nodeName}`,
        namespace,
        pod: podName,
        container: containerName,
        type: 'node-shell',
      });
      setShowNodePicker(false);
      setNodeFilter("");
    } catch (e: unknown) {
      kubeToast.apiError(t("terminalPanel.failedToOpenNode"), e);
      setNodeShellLoading(null);
    }
    setNodeShellLoading(null);
  };

  const handleSelectPod = (pod: ShellPod & { metadata?: { name?: string; namespace?: string } }, containerName?: string, clusterContext?: string) => {
    const podName = pod.metadata?.name ?? "unknown";
    const podNs = pod.metadata?.namespace ?? "default";
    const purpose = podPicker;
    setPodPicker(null);
    if (purpose === "logs") {
      // All of its containers, merged, unless one was picked; on the cluster it was picked on.
      requestPodLogs(podNs, podName, containerName, { cluster: clusterContext });
      return;
    }
    const container = containerName ?? shellContainer(pod) ?? pod.spec?.containers?.[0]?.name;
    addSession({
      id: newTerminalSessionId(),
      label: (pod.spec?.containers?.length ?? 0) > 1 && container ? `${podName}/${container}` : podName,
      namespace: podNs,
      pod: podName,
      container,
      // The cluster the pod was picked on, which needn't be the one the app shows.
      clusterContext: clusterContext || undefined,
      type: "pod-exec",
    });
  };

  // Every way of closing a tab asks first when a YAML tab has edits that aren't applied.
  const handleCloseTerminal = useCallback((id: string) => {
    void closeDockTab(id);
  }, []);

  const sendQuickCommand = (cmd: string) => {
    const targetId = layout === "tabs" ? activeSessionId : (focusedPaneId || activeSessionId);
    if (targetId) {
      const cb = terminalInputCallbacks[targetId];
      if (cb) cb(cmd);
    }
  };

  useEffect(() => {
    if (!pendingExecRequest || handledExecRef.current === pendingExecRequest) return;
    handledExecRef.current = pendingExecRequest;
    if (shellsOffRef.current) {
      kubeToast.warning(shellsOffRef.current);
      clearPendingExec();
      return;
    }
    const { namespace, pod, container } = pendingExecRequest;

    // Hide any open pickers immediately
    setTypePicker(null);
    setPodPicker(null);

    if (container) {
      // Container already specified, create session directly
      addSession({
        id: newTerminalSessionId(),
        label: `${pod}/${container}`,
        namespace,
        pod,
        container,
        type: "pod-exec",
      });
      clearPendingExec();
      return;
    }

    // The pod says which container: its default-container annotation, or
    // its only one. With several and no default, the user picks.
    apiClient.get<{ data: ShellPod }>(`/api/v1/namespaces/${P(namespace)}/pods/${P(pod)}`)
      .then((res) => {
        const containers = shellContainers(res?.data);
        const chosen = shellContainer(res?.data);
        if (chosen || containers.length === 0) {
          addSession({
            id: newTerminalSessionId(),
            label: containers.length > 1 && chosen ? `${pod}/${chosen}` : pod,
            namespace,
            pod,
            container: chosen,
            type: "pod-exec",
          });
        } else {
          setContainerPickerPod({ namespace, pod, containers });
        }
        clearPendingExec();
      })
      .catch(() => {
        // Fallback: create session without container (the server picks as kubectl does)
        addSession({
          id: newTerminalSessionId(),
          label: pod,
          namespace,
          pod,
          type: "pod-exec",
        });
        clearPendingExec();
      });
  }, [pendingExecRequest, clearPendingExec, addSession, shellsOffRef]);

  const handleContainerPickerSelect = (containerName: string) => {
    if (!containerPickerPod) return;
    const { namespace, pod } = containerPickerPod;
    addSession({
      id: newTerminalSessionId(),
      label: `${pod}/${containerName}`,
      namespace,
      pod,
      container: containerName,
      type: "pod-exec",
    });
    setContainerPickerPod(null);
  };

  // An open panel with no sessions offers the terminal types. The picker
  // opens when that becomes true; closing it keeps it closed until then.
  // A tab that arrives (Open in the dock) or the panel closing takes an
  // offered picker away; one the user asked for stays.
  const offerTypePicker = sessions.length === 0 && isPanelOpen && !pendingExecRequest;
  const [typePickerOffered, setTypePickerOffered] = useState(false);
  if (offerTypePicker !== typePickerOffered) {
    setTypePickerOffered(offerTypePicker);
    if (offerTypePicker) setTypePicker((v) => v ?? "offered");
    else setTypePicker((v) => (v === "offered" ? null : v));
  }

  // Esc from inside a picker closes it: the page above the dock keeps its own.
  useEscapeWithin(containerPickerRef, containerPickerPod !== null, () => setContainerPickerPod(null));
  useEscapeWithin(nodePickerRef, showNodePicker, () => setShowNodePicker(false));

  return (
    <div
      data-tour="terminal"
      // The page's single keys leave the dock alone, wherever the focus is in it.
      {...{ [OWN_KEYS]: "" }}
      className={cn(
        "flex flex-col border-t border-border bg-surface shrink-0 min-h-0 overflow-hidden terminal-panel-frame",
        isFullscreen && "fixed inset-0 z-50 border-t-0"
      )}
      style={!shown ? { display: "none" } : isFullscreen ? undefined : { height: `${panelHeight}px` }}
    >
      {/* Resize handle - WAI-ARIA §5.22: a focusable separator is an interactive
           widget when used for keyboard-driven resizing. eslint-plugin-jsx-a11y
           does not yet recognize focusable separators as interactive. */}
      {/* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */}
      {!isFullscreen && (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-valuenow={panelHeight}
          aria-valuemin={MIN_PANEL_HEIGHT}
          aria-valuemax={maxPanelHeight()}
          className={cn(
            "terminal-resize-handle group relative h-2 w-full flex items-center justify-center cursor-row-resize transition-colors border-0 bg-transparent p-0 touch-none",
            isDragging && "is-dragging"
          )}
          aria-label={t("terminalPanel.resizeTerminalPanel")}
          onMouseDown={handleMouseDown}
          onTouchStart={handleTouchStart}
          onDoubleClick={handleDoubleClick}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 50 : 10;
            if (e.key === "ArrowUp") { e.preventDefault(); setPanelHeight(clampPanelHeight(panelHeight + step)); }
            if (e.key === "ArrowDown") { e.preventDefault(); setPanelHeight(clampPanelHeight(panelHeight - step)); }
            if (e.key === "Home") { e.preventDefault(); setPanelHeight(maxPanelHeight()); }
            if (e.key === "End") { e.preventDefault(); setPanelHeight(MIN_PANEL_HEIGHT); }
          }}
        >
          {/* Visual grip indicator - grows on hover for discoverability */}
          <div className={cn(
            "flex items-center justify-center rounded-full transition-[background-color] duration-150",
            "w-8 h-1 group-hover:w-16 group-hover:h-1.5 group-focus-visible:w-16 group-focus-visible:h-1.5",
            isDragging ? "w-20 h-1.5 bg-accent" : "bg-content-tertiary/30 group-hover:bg-accent/60"
          )} />
        </div>
      )}
      {/* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */}

      {/* Toolbar */}
      <TerminalToolbar
        onNewTerminal={handleNewTerminal}
        onShowQuickCmds={() => setShowQuickCmds((v) => !v)}
        onShowColonCmds={() => setShowColonCmds((v) => !v)}
        onSearch={() => {
          const targetId = layout === "tabs" ? activeSessionId : (focusedPaneId || activeSessionId);
          if (targetId) {
            const toggle = terminalSearchToggles[targetId];
            if (toggle) toggle();
          }
        }}
        onClear={() => {
          const targetId = layout === "tabs" ? activeSessionId : (focusedPaneId || activeSessionId);
          if (targetId) {
            const cb = terminalClearCallbacks[targetId];
            if (cb) cb();
          }
        }}
        showQuickCmds={showQuickCmds}
        showColonCmds={showColonCmds}
        activeSessionId={activeSessionId}
      />

      {/* Quick commands bar */}
      {showQuickCmds && sessions.length > 0 && (
        <QuickCommandsBar onSendCommand={sendQuickCommand} />
      )}

      {/* Terminal panes area + overlays */}
      <TerminalPaneContainer onNewTerminal={handleNewTerminal} onCloseTerminal={handleCloseTerminal}>

        {/* Colon commands overlay */}
        <ColonCommands visible={showColonCmds} onClose={() => setShowColonCmds(false)} />

        {/* Empty state */}
        {sessions.length === 0 && !showTypePicker && !showPodPicker && !showNodePicker && !containerPickerPod && (
          // Safe centering: in a dock shorter than this, it starts at the top and scrolls instead of losing its top and its button.
          <div className="absolute inset-0 flex flex-col items-center justify-center-safe gap-3 overflow-y-auto py-3">
            <div className="relative">
              <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-accent/20 to-purple-500/10 flex items-center justify-center ring-1 ring-accent/20 shadow-sm">
                <TerminalSquare className="w-7 h-7 text-accent" />
              </div>
              <div className="absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-full bg-status-success/20 flex items-center justify-center ring-2 ring-surface">
                <span className="w-1.5 h-1.5 rounded-full bg-status-success" />
              </div>
            </div>
            <div className="text-center">
              <h3 className="text-sm font-semibold text-content">{t("dock.empty.title")}</h3>
              <p className="text-xs text-content-tertiary mt-1 max-w-[300px] leading-relaxed">
                {t("dock.empty.body")}
              </p>
            </div>
            <Button
              ref={emptyNewTabRef}
              onClick={handleNewTerminal}
              size="xs"
              className="gap-2 px-4 py-2 shadow-sm"
            >
              <Plus className="w-3.5 h-3.5" />
              {t("dock.newTab")}
              {newTabKey && <kbd className="ml-1 font-sans text-xs text-content-tertiary">{newTabKey}</kbd>}
            </Button>
          </div>
        )}

        {/* Terminal type picker overlay */}
        {showTypePicker && (
          <TerminalTypePicker
            localShellEnabled={localShellEnabled}
            localShellOff={localShellOff}
            nodeShellEnabled={nodeShellEnabled}
            shellsOff={shellsOff}
            onSelect={handleSelectType}
            onClose={closeTypePicker}
            modal={typePicker === "asked"}
          />
        )}

        {/* Pod picker overlay */}
        <PodPicker
          visible={showPodPicker}
          purpose={podPicker ?? "shell"}
          onClose={() => setPodPicker(null)}
          onSelectPod={handleSelectPod}
          namespace={ns}
        />

        {/* Container picker overlay (for direct pod exec from other pages) */}
        {containerPickerPod && (
          <div
            className="absolute inset-0 z-10 flex items-center justify-center bg-surface/90 backdrop-blur-sm"
          >
            <button
              type="button"
              className="absolute inset-0"
              aria-label={t("terminalPanel.closeContainerPicker")}
              onClick={() => setContainerPickerPod(null)}
            />
            <div
              ref={containerPickerRef}
              role="dialog"
              aria-label={t("terminalPanel.containerPicker")}
              {...{ [HOLDS_NO_CHANGE]: "" }}
              className="kg-dropdown-surface relative z-10 bg-surface-elevated border border-border rounded-xl shadow-dropdown w-[340px] max-w-[calc(100vw-1.5rem)] flex flex-col animate-fade-in"
            >
              <div className="flex items-center justify-between px-3 py-2.5 border-b border-border">
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium text-content">{t("terminalPanel.selectContainer")}</div>
                  <div className="text-xs text-content-tertiary font-mono truncate">
                    {t("terminalPanel.podInNamespace", { pod: containerPickerPod.pod, namespace: containerPickerPod.namespace })}
                  </div>
                </div>
                <button onClick={() => setContainerPickerPod(null)} className="text-content-tertiary hover:text-content transition-colors ml-2" aria-label={t("terminalPanel.closeContainerPicker")}>
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="p-1.5">
                <ContainerList containers={containerPickerPod.containers} onPick={handleContainerPickerSelect} label={t("terminalPanel.selectContainer")} takeFocus />
              </div>
            </div>
          </div>
        )}

        {/* Node picker overlay */}
        {showNodePicker && (
          <div
            className="absolute inset-0 z-10 flex items-center justify-center bg-surface/90 backdrop-blur-sm"
          >
            <button
              type="button"
              className="absolute inset-0"
              aria-label={t("terminalPanel.closeNodePicker")}
              onClick={() => setShowNodePicker(false)}
            />
            <div
              ref={nodePickerRef}
              role="dialog"
              aria-label={t("terminalPanel.nodePicker")}
              {...{ [HOLDS_NO_CHANGE]: "" }}
              className="kg-dropdown-surface relative z-10 bg-surface-elevated border border-border rounded-xl shadow-dropdown w-[420px] max-w-[calc(100vw-1.5rem)] max-h-96 flex flex-col animate-fade-in"
            >
              <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border">
                <Search className="w-4 h-4 text-content-tertiary shrink-0" />
                <input
                  type="text"
                  value={nodeFilter}
                  onChange={(e) => setNodeFilter(e.target.value)}
                  placeholder={t("terminalPanel.searchNodes")}
                  className="flex-1 bg-transparent text-sm text-content placeholder:text-content-tertiary focus-visible:outline-none"
                  // eslint-disable-next-line jsx-a11y/no-autofocus
                  autoFocus
                />
                <button onClick={() => setShowNodePicker(false)} className="text-content-tertiary hover:text-content transition-colors" aria-label={t("terminalPanel.closeNodePicker")}>
                  <X className="w-4 h-4" />
                </button>
              </div>
              {/* Warning banner */}
              <div className="flex items-center gap-2 px-3 py-2 bg-status-warning-muted border-b border-status-warning/20">
                <AlertTriangle className="w-3.5 h-3.5 text-status-warning shrink-0" />
                <span className="text-xs text-status-warning">{t("terminalPanel.thisGivesRootAccess")}</span>
              </div>
              <div className="flex-1 overflow-y-auto">
                {filteredNodes.length === 0 && (
                  <div className="py-8 text-center text-xs text-content-tertiary">{t("terminalPanel.noNodesFound")}</div>
                )}
                {filteredNodes.map((node: { metadata?: { name?: string; labels?: Record<string, string> }; status?: { conditions?: Array<{ type?: string; status?: string }> } }) => {
                  const nodeName = node.metadata?.name ?? "";
                  const conditions = node.status?.conditions ?? [];
                  const readyCond = conditions.find((c) => c.type === "Ready");
                  const isReady = readyCond?.status === "True";
                  const roles = Object.keys(node.metadata?.labels ?? {})
                    .filter((l: string) => l.startsWith("node-role.kubernetes.io/"))
                    .map((l: string) => l.replace("node-role.kubernetes.io/", ""));
                  const roleStr = roles.length > 0 ? roles.join(", ") : "worker";
                  const isLoading = nodeShellLoading === nodeName;
                  return (
                    <button
                      key={nodeName}
                      onClick={() => void handleSelectNode(nodeName)}
                      disabled={!isReady || isLoading}
                      className={cn(
                        "w-full text-left px-3 py-2 flex items-center gap-3 text-sm transition-colors",
                        isReady && !isLoading ? "hover:bg-surface-inset cursor-pointer" : "opacity-40 cursor-not-allowed"
                      )}
                    >
                      <div className={cn("w-2 h-2 rounded-full shrink-0", isReady ? "bg-status-success" : "bg-status-error")} />
                      <Server className="w-3.5 h-3.5 text-content-tertiary shrink-0" />
                      <div className="flex-1 min-w-0">
                        <div className="font-mono text-xs text-content truncate">{nodeName}</div>
                        <div className="text-xs text-content-tertiary">{roleStr}</div>
                      </div>
                      {isLoading ? (
                        <span className="text-xs text-accent animate-pulse">{t("terminalPanel.connecting")}</span>
                      ) : (
                        <span className="text-xs text-content-tertiary">{isReady ? t("common.ready") : t("common.notReady")}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </TerminalPaneContainer>

      {/* Status bar */}
      <TerminalStatusBar sessionId={activeSessionId} />
    </div>
  );
}
