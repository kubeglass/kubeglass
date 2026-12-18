// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A pod's Shell tab: shells in its containers, one tab each, with split
 * panes. It opens in the pod's default container (the
 * kubectl.kubernetes.io/default-container annotation, or its only one);
 * a pod with several and no default asks which first. The toolbar says
 * which container ("Container: nginx ▾", a menu to go to another), opens
 * another shell, and has search, clear, full screen and a way out to the
 * dock; the shell, layout, quick commands, history, recording,
 * height and reconnecting are in its More menu, and the terminal's
 * preferences in Settings › Terminal. Its keys act while the focus is in it.
 */
import { useQuery } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  Circle,
  Clock,
  Container,
  Download,
  Eraser,
  ExternalLink,
  FileText,
  Maximize2,
  Minimize2,
  MoreVertical,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Square,
  X,
  Zap,
} from "lucide-react";
import { type ElementType, type MouseEvent as ReactMouseEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { Tooltip } from "@/components/ui";
import { isAppModAt, isInShell, TERMINAL_KEYS_ATTR } from "@/hooks/ui/useTerminalShortcuts";
import { keepTabIn } from "@/hooks/useFocusTrap";
import { useLatest } from "@/hooks/useLatest";
import { t } from "@/i18n";
import { apiClient, P } from "@/lib/api";
import { withKeyHint } from "@/lib/extension-keys";
import { modalDialogOpen, OWN_KEYS } from "@/lib/key-scope";
import { shellOrDebugger } from "@/lib/terminal/debug-container";
import { shellContainer, shellContainers } from "@/lib/terminal/dock";
import { useKnownNoShell } from "@/lib/terminal/no-shell";
import { isTypingTarget } from "@/lib/typing-target";
import { cn, isMac } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { shellTabs, terminalClearCallbacks, terminalConnections, terminalInputCallbacks, terminalInstances, terminalSearchToggles, useTerminalStore } from "@/stores/terminalStore";
import type { ShellType, TerminalLayout, TerminalSession } from "@/types/terminal";

import { CommandHistory } from "./CommandHistory";
import { ContainerList } from "./ContainerChoice";
import { QuickCommandsBar } from "./QuickCommandsBar";
import { downloadRecording, recordingOf, toggleRecording } from "./SessionRecorder";
import { type MenuGroup, TerminalMenu } from "./TerminalMoreMenu";
import { TerminalPaneContainer } from "./TerminalPaneContainer";
import { INLINE_HEIGHTS, INLINE_MAX_HEIGHT, INLINE_MIN_HEIGHT, TERMINAL_SIZES, terminalSizeLabel } from "./terminalSizes";
import { TerminalStatusBar } from "./TerminalStatusBar";
import { ToolbarPopover } from "./ToolbarPopover";
interface InlinePodTerminalProps {
  namespace: string;
  podName: string;
  /** Pre-selected container (optional). */
  containerName?: string;
}

interface PodDetail {
  metadata?: { name?: string; namespace?: string; annotations?: Record<string, string> };
  spec?: {
    securityContext?: { runAsUser?: number };
    containers?: Array<{ name: string; image?: string }>;
    initContainers?: Array<{ name: string; image?: string }>;
    ephemeralContainers?: Array<{ name: string; image?: string; targetContainerName?: string; securityContext?: { runAsUser?: number; capabilities?: { add?: string[] } } }>;
  };
  status?: {
    phase?: string;
    containerStatuses?: Array<{ name: string; ready: boolean; state?: { running?: unknown } }>;
    ephemeralContainerStatuses?: Array<{ name: string; state?: { running?: unknown } }>;
  };
}

/**
 * Local session tracking: the ids of the store's sessions this tab shows.
 * Their container and shell are the store's, which a tab changes when it
 * moves to a debug container or to the shell the image has.
 */
interface InlineSession {
  id: string;
}

const SHELLS: { value: ShellType | "auto"; label: string }[] = [
  { value: "auto", get label() { return t("inlineTerminal.auto"); } },
  { value: "bash", /* i18n-ignore */ label: "bash" },
  { value: "sh", /* i18n-ignore */ label: "sh" },
  { value: "zsh", /* i18n-ignore */ label: "zsh" },
  { value: "ash", /* i18n-ignore */ label: "ash" },
];

const layoutOptions: { key: TerminalLayout; label: string }[] = [
  { key: "tabs", get label() { return t("inlineTerminal.single"); } },
  { key: "split-h", get label() { return t("inlineTerminal.sideBySide"); } },
  { key: "split-v", get label() { return t("inlineTerminal.stacked"); } },
  { key: "grid", get label() { return t("inlineTerminal.grid22"); } },
];

/** An icon button of the toolbar; the tooltip may add its shortcut to the name. */
function ToolButton({ icon: Icon, label, tooltip, onClick, pressed }: { icon: ElementType; label: string; tooltip?: string; onClick: (e: ReactMouseEvent<HTMLButtonElement>) => void; pressed?: boolean }) {
  return (
    <Tooltip content={tooltip ?? label}>
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        aria-pressed={pressed}
        className={cn(
          "inline-flex size-6 items-center justify-center rounded-md transition-colors",
          pressed ? "bg-accent-muted text-accent" : "text-content-tertiary hover:bg-surface-inset hover:text-content-secondary",
        )}
      >
        <Icon className="size-3.5" aria-hidden />
      </button>
    </Tooltip>
  );
}

export function InlinePodTerminal({ namespace, podName, containerName }: InlinePodTerminalProps) {
  const [inlineSessions, setInlineSessions] = useState<InlineSession[]>([]);
  const [activeLocalId, setActiveLocalId] = useState<string | null>(null);
  const [localLayout, setLocalLayout] = useState<TerminalLayout>("tabs");
  const [localSplitRatios, setLocalSplitRatios] = useState<Record<string, number>>({});
  const [focusedLocalId, setFocusedLocalId] = useState<string | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);
  const [inlineHeight, setInlineHeight] = useState(INLINE_HEIGHTS.medium);
  const [isResizing, setIsResizing] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const navigate = useNavigate();

  const [showContainerPicker, setShowContainerPicker] = useState(false);
  const [showQuickCmds, setShowQuickCmds] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  const sessionIdsRef = useRef<string[]>([]);
  const inlineSessionsRef = useRef<InlineSession[]>([]);
  const initializedRef = useRef(false);
  const containerPickerRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const resizeRef = useRef({ active: false, startY: 0, startH: 0 });

  const addSession = useTerminalStore((s) => s.addSession);
  const removeSession = useTerminalStore((s) => s.removeSession);
  const sessions = useTerminalStore((s) => s.sessions);
  const recordings = useTerminalStore((s) => s.recordings);

  // Keep refs in sync with state
  useEffect(() => {
    inlineSessionsRef.current = inlineSessions;
    sessionIdsRef.current = inlineSessions.map((s) => s.id);
  }, [inlineSessions]);

  const { data: podDetail, isFetchedAfterMount } = useQuery<PodDetail>({
    queryKey: ["pod-detail-inline-term", namespace, podName],
    queryFn: async () => {
      const res = await apiClient.get<PodDetail>(
        `/api/v1/namespaces/${P(namespace)}/pods/${P(podName)}`
      );
      return (res as { data?: PodDetail }).data ?? (res as PodDetail);
    },
    enabled: !!namespace && !!podName,
  });

  const containers = useMemo(
    () => podDetail?.spec?.containers?.map((c) => c.name) ?? [],
    [podDetail]
  );

  // Each with whether it runs and whether the annotation makes it the default.
  const containerOptions = useMemo(() => shellContainers(podDetail), [podDetail]);

  const addInlineSession = useCallback(
    (container: string, shell: ShellType | "auto" = "auto") => {
      const id = `inline-${namespace}-${podName}-${container}-${Date.now()}`;
      addSession({
        id,
        label: `${podName}/${container}`,
        namespace,
        pod: podName,
        container,
        type: "pod-exec",
        shellType: shell === "auto" ? undefined : shell,
        // This page's own: the dock leaves it alone.
        inline: true,
      });

      const newSession: InlineSession = { id };
      setInlineSessions((prev) => [...prev, newSession]);
      setActiveLocalId(id);
      setFocusedLocalId(id);
    },
    [namespace, podName, addSession]
  );

  const removeInlineSession = useCallback(
    (id: string) => {
      removeSession(id);
      setInlineSessions((prev) => prev.filter((s) => s.id !== id));
      setActiveLocalId((prev) => {
        if (prev !== id) return prev;
        const remaining = inlineSessionsRef.current.filter((s) => s.id !== id);
        return remaining[0]?.id ?? null;
      });
      setFocusedLocalId((prev) => {
        if (prev !== id) return prev;
        const remaining = inlineSessionsRef.current.filter((s) => s.id !== id);
        return remaining[0]?.id ?? null;
      });
    },
    [removeSession]
  );

  /** The store's session of a tab: its container and shell. */
  const storeSession = useCallback(
    (id: string | null) => (id ? useTerminalStore.getState().sessions.find((s) => s.id === id) : undefined),
    [],
  );

  /** Switch shell for the active tab - tears down & recreates the session. */
  const switchShell = useCallback(
    (shell: ShellType | "auto") => {
      const current = storeSession(activeLocalId);
      if (!activeLocalId || !current?.container || (current.shellType ?? "auto") === shell) return;
      const container = current.container;
      removeInlineSession(activeLocalId);
      // Small delay so removal completes before recreate
      setTimeout(() => addInlineSession(container, shell), 50);
    },
    [activeLocalId, removeInlineSession, addInlineSession, storeSession]
  );

  // StrictMode-safe mount tracking.
  // React 18+ StrictMode double-mounts: mount -> cleanup -> mount.
  // We use a ref to track whether the component is currently mounted
  // so the cleanup can decide whether to actually tear down sessions
  // (real unmount) or skip (StrictMode simulated unmount).
  const mountedRef = useRef(true);

  // The container the first shell opens in: the one the address names (a
  // debug container too), else the pod's default. With several and no
  // default, the user picks first. One without a shell opens in its running
  // debug container, so coming back to the tab attaches to it again; that
  // needs the pod as it is now, not as it was cached.
  const cluster = useAppStore((s) => s.currentContext);
  const ephemeral = podDetail?.spec?.ephemeralContainers?.map((c) => c.name) ?? [];
  const named = containerName && (containers.includes(containerName) || ephemeral.includes(containerName)) ? containerName : undefined;
  const preferred = named ?? shellContainer(podDetail);
  const noShell = useKnownNoShell(cluster, namespace, podName, preferred);
  const initialContainer = !isFetchedAfterMount ? undefined : preferred && !named ? shellOrDebugger(podDetail, preferred, noShell) : preferred;
  const askContainer = isFetchedAfterMount && containers.length > 1 && !preferred && inlineSessions.length === 0;

  /** Create initial session once containers are loaded. */
  useEffect(() => {
    mountedRef.current = true;
    if (!initializedRef.current && initialContainer) {
      initializedRef.current = true;
      addInlineSession(initialContainer);
    }

    return () => {
      mountedRef.current = false;
      // Defer cleanup so that if React StrictMode is about to re-mount us,
      // the second mount's effects run first and set mountedRef back to true.
      // If this is a real unmount mountedRef stays false -> sessions are removed.
      const idsSnapshot = [...sessionIdsRef.current];
      setTimeout(() => {
        if (!mountedRef.current) {
          idsSnapshot.forEach((id) => {
            useTerminalStore.getState().removeSession(id);
          });
        }
      }, 0);
      // Allow re-init on StrictMode second mount
      initializedRef.current = false;
    };
  }, [initialContainer]); // eslint-disable-line react-hooks/exhaustive-deps

  const fullSessions: TerminalSession[] = useMemo(
    () =>
      inlineSessions
        .map((ls) => sessions.find((s) => s.id === ls.id))
        .filter((s): s is TerminalSession => !!s),
    [inlineSessions, sessions],
  );

  const activeSession = fullSessions.find((s) => s.id === activeLocalId);
  const activeContainer = activeSession?.container;

  const setLocalSplitRatio = useCallback((key: string, ratio: number) => {
    setLocalSplitRatios((prev) => ({ ...prev, [key]: ratio }));
  }, []);

  const paneSource = useMemo(
    () => ({
      sessions: fullSessions,
      activeSessionId: activeLocalId,
      layout: localLayout,
      focusedPaneId: focusedLocalId,
      setFocusedPane: setFocusedLocalId,
      zoomedPaneId: null as string | null,
      splitRatios: localSplitRatios,
      setSplitRatio: setLocalSplitRatio,
    }),
    [fullSessions, activeLocalId, localLayout, focusedLocalId, localSplitRatios, setLocalSplitRatio]
  );

  const getTargetId = useCallback(() => {
    return localLayout === "tabs" ? activeLocalId : (focusedLocalId || activeLocalId);
  }, [localLayout, activeLocalId, focusedLocalId]);

  const sendQuickCommand = useCallback(
    (cmd: string) => {
      const targetId = getTargetId();
      if (targetId) {
        const cb = terminalInputCallbacks[targetId];
        if (cb) cb(cmd);
      }
    },
    [getTargetId]
  );

  const clearTerminal = useCallback(() => {
    const targetId = getTargetId();
    if (targetId) {
      const cb = terminalClearCallbacks[targetId];
      if (cb) cb();
    }
  }, [getTargetId]);

  const toggleSearch = useCallback(() => {
    const targetId = getTargetId();
    if (targetId) {
      const toggle = terminalSearchToggles[targetId];
      if (toggle) toggle();
    }
  }, [getTargetId]);

  const openInPanel = useCallback(() => {
    if (activeContainer) {
      useTerminalStore.getState().requestPodExec(namespace, podName, activeContainer);
    }
  }, [namespace, podName, activeContainer]);

  // The page's Open a shell (s) while this tab shows: the shell again when
  // it has ended, else the keyboard for it.
  useEffect(() => {
    const key = `${namespace}/${podName}`;
    const open = () => {
      const id = getTargetId();
      const current = storeSession(id);
      if (!id || !current) return;
      if (current.disconnected && !current.connected) terminalConnections[id]?.reconnect();
      else terminalInstances[id]?.focus();
    };
    shellTabs[key] = open;
    return () => {
      if (shellTabs[key] === open) delete shellTabs[key];
    };
  }, [namespace, podName, getTargetId, storeSession]);

  const reconnect = useCallback(() => {
    const current = storeSession(activeLocalId);
    if (!activeLocalId || !current?.container) return;
    const container = current.container;
    const shell = current.shellType ?? "auto";
    removeInlineSession(activeLocalId);
    setTimeout(() => addInlineSession(container, shell), 50);
  }, [activeLocalId, removeInlineSession, addInlineSession, storeSession]);

  /** Go to a shell in container: its open tab, else a new one. */
  const goToContainer = useCallback((container: string) => {
    setShowContainerPicker(false);
    const open = inlineSessionsRef.current.find((ls) => storeSession(ls.id)?.container === container);
    if (open) {
      setActiveLocalId(open.id);
      setFocusedLocalId(open.id);
    } else {
      addInlineSession(container);
    }
  }, [addInlineSession, storeSession]);

  const clampInlineHeight = useCallback(
    (h: number) => Math.min(Math.max(h, INLINE_MIN_HEIGHT), INLINE_MAX_HEIGHT),
    []
  );

  const startInlineResize = useCallback(
    (clientY: number) => {
      resizeRef.current = { active: true, startY: clientY, startH: inlineHeight };
      setIsResizing(true);

      const onMove = (ev: MouseEvent | TouchEvent) => {
        if (!resizeRef.current.active) return;
        ev.preventDefault();
        const y = "touches" in ev ? ev.touches[0]!.clientY : ev.clientY;
        const diff = y - resizeRef.current.startY;
        setInlineHeight(clampInlineHeight(resizeRef.current.startH + diff));
      };

      const onUp = () => {
        resizeRef.current.active = false;
        setIsResizing(false);
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        document.removeEventListener("touchmove", onMove);
        document.removeEventListener("touchend", onUp);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
      };

      document.body.style.userSelect = "none";
      document.body.style.cursor = "row-resize";
      document.addEventListener("mousemove", onMove, { passive: false });
      document.addEventListener("mouseup", onUp);
      document.addEventListener("touchmove", onMove, { passive: false });
      document.addEventListener("touchend", onUp);
    },
    [inlineHeight, clampInlineHeight]
  );

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Only with the focus in this terminal; elsewhere the page keeps ⌘F and ⌘K.
      if (!(e.target instanceof Node) || !rootRef.current?.contains(e.target)) return;
      // ⌘ on a Mac, where Ctrl stays the shell's (Ctrl+K kills the line);
      // elsewhere Ctrl, and in the shell itself Ctrl+Shift.
      const isMeta = isAppModAt(e);
      // ⌘F, or Ctrl+F and Ctrl+Shift+F off a Mac, where only the second works in the shell (as in the dock)
      if (isMeta && (e.key === "f" || (!isMac && e.key === "F"))) {
        e.preventDefault();
        toggleSearch();
      }
      // ⌘↑ (Ctrl+Shift+↑ off a Mac) leaves the shell for its toolbar, where
      // Tab and Esc work: the shell keeps both, so there was no way out.
      if (isMeta && e.key === "ArrowUp" && !e.altKey && isInShell(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        rootRef.current?.querySelector<HTMLElement>("[role=toolbar] button:not([disabled])")?.focus();
        return;
      }
      // Ctrl/Cmd + K -> Clear (and not the command palette as well)
      if (isMeta && e.key === "k") {
        e.preventDefault();
        e.stopPropagation();
        clearTerminal();
      }
      // Ctrl/Cmd + D -> Split horizontal
      if (isMeta && !e.shiftKey && e.key === "d") {
        if (inlineSessionsRef.current.length >= 2) {
          e.preventDefault();
          setLocalLayout("split-h");
        }
      }
      // Ctrl/Cmd + Shift + D -> Split vertical
      if (isMeta && e.shiftKey && e.key === "D") {
        if (inlineSessionsRef.current.length >= 2) {
          e.preventDefault();
          setLocalLayout("split-v");
        }
      }
    };
    // Capture, so ⌘K is taken before the command palette sees it.
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [toggleSearch, clearTerminal]);

  // Over the page, a maximized terminal keeps Tab round its own controls
  // (in the shell Tab is the shell's), from the page around it too. Esc
  // restores its size wherever the focus is, except in the shell, where Esc
  // is the program's (vim's), in a field of its own (the search), and while
  // one of its menus or a dialog is open: those close first. A menu's Esc
  // closes it before this listener runs, and React may render in between,
  // so whether one was open is read as the key comes, in the capture phase.
  const menuOpenRef = useLatest(showMore || showHistory || showContainerPicker);
  useEffect(() => {
    if (!isExpanded) return;
    let menuAtPress = false;
    const onCapture = (e: KeyboardEvent) => {
      if (e.key === "Escape") menuAtPress = menuOpenRef.current;
    };
    const onKey = (e: KeyboardEvent) => {
      const root = rootRef.current;
      const target = e.target instanceof Node ? e.target : null;
      if (!root || !target) return;
      if (e.key === "Tab") {
        // Not from a menu it opened (a layer of its own), whose Tab is the menu's.
        if ((root.contains(target) || target.contains(root)) && !isInShell(target)) keepTabIn(root, e);
        return;
      }
      if (e.key !== "Escape" || e.defaultPrevented || menuAtPress || modalDialogOpen() || isTypingTarget(target)) return;
      e.preventDefault();
      setIsExpanded(false);
    };
    window.addEventListener("keydown", onCapture, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onCapture, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [isExpanded, menuOpenRef]);

  const isRecording = !!sessions.find((s) => s.id === activeLocalId)?.isRecording;
  // The shell's recording once it has stopped, to save.
  const saved = activeLocalId && !isRecording ? recordingOf(recordings, activeLocalId) : undefined;
  const menuGroups: MenuGroup[] = [
    {
      label: t("inlineTerminal.shell"),
      row: true,
      items: SHELLS.map((sh) => ({ label: sh.label, checked: (activeSession?.shellType ?? "auto") === sh.value, onClick: () => switchShell(sh.value) })),
    },
    ...(inlineSessions.length > 1 ? [{
      label: t("inlineTerminal.layoutGroup"),
      items: layoutOptions.map((o) => ({ label: o.label, checked: localLayout === o.key, onClick: () => setLocalLayout(o.key) })),
    }] : []),
    {
      label: t("terminalMoreMenu.commands"),
      items: [
        { icon: Zap, label: t("inlineTerminal.quickCommands"), active: showQuickCmds, onClick: () => setShowQuickCmds((v) => !v) },
        { icon: Clock, label: t("inlineTerminal.commandHistory"), onClick: () => setShowHistory(true) },
      ],
    },
    {
      label: t("inlineTerminal.session"),
      items: [
        { icon: isRecording ? Square : Circle, label: isRecording ? t("terminalMoreMenu.stopRecording") : t("terminalMoreMenu.startRecording"), danger: isRecording, onClick: () => activeLocalId && toggleRecording(activeLocalId) },
        ...(saved ? [
          { icon: Download, label: t("recorder.downloadCast"), onClick: () => downloadRecording(saved, "cast") },
          { icon: FileText, label: t("recorder.downloadText"), onClick: () => downloadRecording(saved, "txt") },
        ] : []),
        { icon: RefreshCw, label: t("inlineTerminal.reconnect"), onClick: reconnect },
      ],
    },
    // Another way to set the height than dragging the bottom edge (WCAG 2.5.7).
    {
      label: t("terminalHeight.inline"),
      row: true,
      items: TERMINAL_SIZES.map((size) => ({
        label: terminalSizeLabel(size),
        checked: !isExpanded && inlineHeight === INLINE_HEIGHTS[size],
        onClick: () => { setInlineHeight(INLINE_HEIGHTS[size]); setIsExpanded(false); },
      })),
    },
    {
      label: t("terminalMoreMenu.preferences"),
      items: [{ icon: Settings, label: t("terminalMoreMenu.terminalSettings"), onClick: () => void navigate("/settings?tab=terminal") }],
    },
  ];

  if (!podDetail) {
    return (
      <div className="flex items-center justify-center h-full min-h-[400px] text-content-tertiary">
        <div className="flex items-center gap-2 text-sm">
          <RefreshCw className="w-4 h-4 animate-spin" />
          {t("inlineTerminal.loadingPodInfo")}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      // Keys typed here are the shell's: the page's and the list's single keys leave them alone.
      {...{ [TERMINAL_KEYS_ATTR]: "", [OWN_KEYS]: "" }}
      // Maximized it is over the page (detailKeys), and a click in it keeps the focus in it.
      data-covers-page={isExpanded ? "" : undefined}
      tabIndex={isExpanded ? -1 : undefined}
      className={cn(
        "flex flex-col bg-[var(--surface)] kg-card-flat overflow-hidden",
        isExpanded ? "fixed inset-4 z-50 shadow-dropdown transition-all duration-300" : "transition-[border-color,box-shadow] duration-150"
      )}
      style={isExpanded ? undefined : { height: inlineHeight }}
    >
      <div
        className="flex h-8 shrink-0 items-center gap-1 border-b border-border bg-surface-inset/50 px-1.5"
        role="toolbar"
        aria-label={t("inlineTerminal.inlineTerminalToolbar")}
        // The key that comes here from the shell (handleKeyDown).
        aria-keyshortcuts={isMac ? "Meta+ArrowUp" : "Control+Shift+ArrowUp"}
      >
        {/* Which container: a menu to go to another one's shell. Its name
            gives way (truncated) before the buttons do on a narrow screen. */}
        {containers.length > 1 ? (
          <button
            ref={containerPickerRef}
            type="button"
            onClick={() => setShowContainerPicker((v) => !v)}
            className={cn(
              "inline-flex h-6 min-w-0 max-w-[60%] items-center gap-1 rounded-md px-1.5 text-xs transition-colors",
              showContainerPicker ? "bg-accent-muted text-accent" : "text-content-secondary hover:bg-surface-inset hover:text-content",
            )}
            aria-haspopup="menu"
            aria-expanded={showContainerPicker}
            aria-label={t("inlineTerminal.container", { container: activeContainer ?? t("inlineTerminal.noContainerYet") })}
          >
            <Container className="size-3.5 shrink-0" aria-hidden />
            {/* On a phone the icon says it; the button's name says it in words. */}
            <span className="hidden shrink-0 sm:inline">{t("inlineTerminal.containerLabel")}</span>
            <span className="min-w-0 truncate font-mono text-content">{activeContainer ?? t("inlineTerminal.noContainerYet")}</span>
            <ChevronDown className={cn("size-3 shrink-0 transition-transform", showContainerPicker && "rotate-180")} aria-hidden />
          </button>
        ) : (
          <span className="inline-flex h-6 min-w-0 max-w-[60%] items-center gap-1 px-1.5 text-xs text-content-secondary">
            <Container className="size-3.5 shrink-0" aria-hidden />
            <span className="hidden shrink-0 sm:inline">{t("inlineTerminal.containerLabel")}</span>
            <span className="min-w-0 truncate font-mono text-content">{activeContainer ?? containers[0]}</span>
          </span>
        )}
        <ToolbarPopover anchorRef={containerPickerRef} open={showContainerPicker} onClose={() => setShowContainerPicker(false)} width={260} align="start" className="py-1">
          <div role="menu" aria-label={t("inlineTerminal.containers")}>
            {containerOptions.map((c) => {
              const openCount = fullSessions.filter((s) => s.container === c.name).length;
              return (
                <button
                  key={c.name}
                  type="button"
                  role="menuitemradio"
                  aria-checked={c.name === activeContainer}
                  onClick={() => goToContainer(c.name)}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-content hover:bg-surface-inset"
                >
                  <Check className={cn("size-3.5 shrink-0", c.name === activeContainer ? "text-accent" : "invisible")} aria-hidden />
                  <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", c.running ? "bg-status-success" : "bg-status-warning")} />
                  <span className="min-w-0 flex-1 truncate font-mono">{c.name}</span>
                  {c.isDefault && <span className="shrink-0 rounded bg-surface-inset px-1 kg-text-small text-content-secondary">{t("containerChoice.default")}</span>}
                  {openCount > 0 && <span className="shrink-0 kg-text-small text-content-tertiary">{t("inlineTerminal.open", { openCount })}</span>}
                </button>
              );
            })}
          </div>
        </ToolbarPopover>

        {/* The shells open, when there are several */}
        {inlineSessions.length > 1 && (
          <div
            className="flex min-w-0 items-center gap-0.5 overflow-x-auto scrollbar-none border-l border-border pl-1"
            role="tablist"
            aria-label={t("inlineTerminal.containerSessions")}
          >
            {fullSessions.map((ls) => {
              const isActive = activeLocalId === ls.id;
              const isConnected = ls.connected && !ls.disconnected;
              return (
                <div
                  key={ls.id}
                  role="tab"
                  tabIndex={0}
                  aria-selected={isActive}
                  aria-label={t("inlineTerminal.container", { container: ls.container ?? "" })}
                  className={cn(
                    "group flex shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors",
                    isActive ? "bg-surface text-content shadow-xs" : "text-content-tertiary hover:bg-surface-inset hover:text-content-secondary",
                  )}
                  onClick={() => {
                    setActiveLocalId(ls.id);
                    setFocusedLocalId(ls.id);
                  }}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setActiveLocalId(ls.id); setFocusedLocalId(ls.id); } }}
                >
                  <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", isConnected ? "bg-status-success" : "animate-pulse bg-status-warning")} />
                  <span className="max-w-[120px] truncate font-mono">{ls.container}</span>
                  {ls.shellType && <span className="font-mono text-content-tertiary">{ls.shellType}</span>}
                  <button
                    className="opacity-0 transition-opacity hover:text-status-error group-hover:opacity-100 focus-visible:opacity-100"
                    onClick={(e) => {
                      e.stopPropagation();
                      removeInlineSession(ls.id);
                    }}
                    aria-label={t("inlineTerminal.close", { container: ls.container ?? "" })}
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {activeContainer && (
          <ToolButton icon={Plus} label={t("inlineTerminal.anotherShell", { container: activeContainer })} onClick={() => addInlineSession(activeContainer)} />
        )}

        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {isRecording && (
            <span className="mr-1 flex h-5 items-center gap-1 rounded-full bg-status-error/10 px-1.5 text-xs font-bold text-status-error">
              <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-current" />
              {t("inlineTerminal.recording")}
            </span>
          )}
          <ToolButton icon={Search} label={t("inlineTerminal.searchTerminal")} tooltip={withKeyHint(t("inlineTerminal.searchTerminal"), "search")} onClick={toggleSearch} />
          <ToolButton icon={Eraser} label={t("inlineTerminal.clearTerminal")} tooltip={withKeyHint(t("inlineTerminal.clearTerminal"), "clear")} onClick={clearTerminal} />
          <Tooltip content={t("terminalToolbar.moreTerminalActions")}>
            <button
              ref={moreRef}
              type="button"
              onClick={() => { setShowHistory(false); setShowMore((v) => !v); }}
              className={cn(
                "inline-flex size-6 items-center justify-center rounded-md transition-colors",
                showMore || showHistory ? "bg-accent-muted text-accent" : "text-content-tertiary hover:bg-surface-inset hover:text-content-secondary",
              )}
              aria-label={t("terminalToolbar.moreTerminalActions")}
              aria-haspopup="menu"
              aria-expanded={showMore}
            >
              <MoreVertical className="size-3.5" aria-hidden />
            </button>
          </Tooltip>
          <ToolbarPopover anchorRef={moreRef} open={showMore} onClose={() => setShowMore(false)} width={220}>
            <TerminalMenu label={t("terminalToolbar.moreTerminalActions")} groups={menuGroups} onSelect={() => setShowMore(false)} />
          </ToolbarPopover>
          {showHistory && activeLocalId && (
            <ToolbarPopover anchorRef={moreRef} open onClose={() => setShowHistory(false)} width={320}>
              <CommandHistory sessionId={activeLocalId} visible onClose={() => setShowHistory(false)} embedded />
            </ToolbarPopover>
          )}
          <ToolButton
            icon={isExpanded ? Minimize2 : Maximize2}
            label={isExpanded ? t("inlineTerminal.restoreSize") : t("inlineTerminal.maximize")}
            onClick={(e) => {
              // Safari and Firefox on a Mac don't focus a clicked button: keep
              // the focus here, in the shell's toolbar, where Esc restores the
              // size and the page's keys leave the page under it alone.
              e.currentTarget.focus();
              setIsExpanded((v) => !v);
            }}
            pressed={isExpanded}
          />
          <ToolButton icon={ExternalLink} label={t("inlineTerminal.openInTerminalPanel")} onClick={openInPanel} />
        </div>
      </div>

      {showQuickCmds && inlineSessions.length > 0 && (
        <QuickCommandsBar onSendCommand={sendQuickCommand} />
      )}

      <div className="flex-1 min-h-0 flex flex-col">
        <TerminalPaneContainer
          onNewTerminal={() => (containers.length > 1 ? setShowContainerPicker(true) : addInlineSession(activeContainer ?? containers[0] ?? ""))}
          onCloseTerminal={removeInlineSession}
          source={paneSource}
        >
          {/* Several containers and no default: which one, before a shell opens. */}
          {askContainer && inlineSessions.length === 0 && (
            <div className="absolute inset-0 flex items-center justify-center overflow-y-auto bg-surface p-4">
              <div className="w-full max-w-sm space-y-2">
                <p className="text-sm font-medium text-content">{t("inlineTerminal.whichContainer")}</p>
                <p className="text-xs text-content-secondary">{t("inlineTerminal.whichContainerBody", { count: containers.length })}</p>
                {/* The user asked for a shell: the keys go to the list (the tab's own, so the page's single keys don't run). */}
                <ContainerList containers={containerOptions} onPick={goToContainer} label={t("inlineTerminal.containers")} takeFocus />
              </div>
            </div>
          )}
        </TerminalPaneContainer>
      </div>

      <TerminalStatusBar sessionId={activeLocalId} />

      {/* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */}
      {!isExpanded && (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-valuenow={inlineHeight}
          aria-valuemin={INLINE_MIN_HEIGHT}
          aria-valuemax={INLINE_MAX_HEIGHT}
          aria-label={t("inlineTerminal.resizeInlineTerminal")}
          className={cn(
            "terminal-resize-handle group relative h-2 w-full flex items-center justify-center cursor-row-resize transition-colors border-0 bg-transparent p-0 touch-none shrink-0",
            isResizing && "is-dragging"
          )}
          onMouseDown={(e) => { e.preventDefault(); startInlineResize(e.clientY); }}
          onTouchStart={(e) => { e.preventDefault(); startInlineResize(e.touches[0]!.clientY); }}
          onDoubleClick={() => setInlineHeight(inlineHeight === INLINE_HEIGHTS.medium ? INLINE_HEIGHTS.small : INLINE_HEIGHTS.medium)}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 50 : 10;
            if (e.key === "ArrowDown") { e.preventDefault(); setInlineHeight(clampInlineHeight(inlineHeight + step)); }
            if (e.key === "ArrowUp") { e.preventDefault(); setInlineHeight(clampInlineHeight(inlineHeight - step)); }
          }}
        >
          <div className={cn(
            "flex items-center justify-center rounded-full transition-all duration-150",
            "w-8 h-1 group-hover:w-16 group-hover:h-1.5 group-focus-visible:w-16 group-focus-visible:h-1.5",
            isResizing ? "w-20 h-1.5 bg-accent" : "bg-content-tertiary/30 group-hover:bg-accent/60"
          )} />
        </div>
      )}
      {/* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */}

      {isExpanded && (
        <div
          className="fixed inset-0 bg-black/50 -z-10"
          onClick={() => setIsExpanded(false)}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') setIsExpanded(false); }}
          role="button"
          tabIndex={0}
          aria-label={t("inlineTerminal.collapseTerminal")}
        />
      )}
    </div>
  );
}
