// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Terminal - xterm.js-based terminal component with WebSocket exec.
 *
 * Renders an interactive terminal session backed by a WebSocket
 * connection to the Kubernetes exec API (or a local shell). Includes
 * WebGL rendering, search addon, Unicode 11 support, configurable
 * themes, reconnection logic, broadcast mode, and session recording.
 */
import "@xterm/xterm/css/xterm.css";

import { useQueryClient } from "@tanstack/react-query";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal as XTerm } from "@xterm/xterm";
import { RotateCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { takeCommandToRun, whenQuiet } from "@/components/extensions/runCommand";
import { kubeToast } from "@/components/notifications/Toast";
import { checkConnectionSoon } from "@/hooks/cluster/useHealthCheck";
import { t } from "@/i18n";
import { exitDemoMode, isDemoMode } from "@/lib/api";
import { signingOutHere } from "@/lib/auth";
import { writeClipboard } from "@/lib/clipboard";
import { marksFor } from "@/lib/cluster-marks";
import { hasNotificationPermission, notifyCommandComplete, shouldNotify } from "@/lib/DesktopNotifications";
import { altKeySequence } from "@/lib/terminal/alt-keys";
import { attachCommandCapture, type CommandCapture, inputSource } from "@/lib/terminal/command-capture";
import { type DemoGet, demoKubectl } from "@/lib/terminal/demo-kubectl";
import { closeOutcome, type ExecRefusal, forbiddenMessage, isExecRefusal, isNoShell, localShellIsOff, noticeText, type SeenError } from "@/lib/terminal/exec-close";
import { InputSender } from "@/lib/terminal/input-sender";
import { kubeGlassStopped } from "@/lib/terminal/server-stopped";
import { attachShellIntegration, ShellIntegrationManager } from "@/lib/terminal/ShellIntegrationManager";
import { configureSmartSelection } from "@/lib/terminal/SmartSelection";
import { attachStatusColors } from "@/lib/terminal/status-colors";
import { builtInThemes, darkTheme, lightTheme } from "@/lib/terminal/terminal-themes";
import { isTypingTarget } from "@/lib/typing-target";
import { WS_CLOSE_FORBIDDEN, wsRefusal, wsUrl } from "@/lib/ws-url";
import { resolveTheme, useAppStore } from "@/stores/appStore";
import { focusOnConnect, terminalConnections, terminalInputCallbacks, useTerminalStore } from "@/stores/terminalStore";
import type { ClusterInfo } from "@/types/cluster";
import type { CustomTerminalTheme, TerminalType } from "@/types/terminal";

import { CommandBlockGutter, GUTTER_WIDTH } from "./CommandBlockGutter";
import { useTabCluster } from "./dockTabs";
import { NoShell } from "./NoShell";
import { sayRecordingEnded } from "./SessionRecorder";
import { ShellRefused } from "./ShellRefused";
import { TerminalSearch } from "./TerminalSearch";
/** Check if a hex background color is dark (perceived luminance < 0.4). */
function isDarkBackground(bg: string): boolean {
  const hex = bg.replace("#", "");
  if (hex.length < 6) return true;
  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;
  // sRGB relative luminance
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance < 0.4;
}

/**
 * Fits the terminal to its element, unless the element isn't shown (a
 * background tab or pane). A hidden element's size reads as its CSS, and
 * "100%" parses as 100px, so the fit would shrink the terminal and the
 * shell in it to a few columns, cutting off the line the cursor is on.
 */
function fitShown(fit: FitAddon | null, el: HTMLElement | null) {
  if (fit && el && el.clientWidth > 0 && el.clientHeight > 0) fit.fit();
}

/** Resolve the xterm.js theme colors for the current app + terminal theme state. */
function resolveXtermTheme(
  appTheme: "dark" | "light",
  termActiveId: string | undefined,
  customs: readonly CustomTerminalTheme[],
) {
  let id = termActiveId ?? "auto";
  if (id === "auto") id = appTheme === "dark" ? "dark" : "light";
  if (appTheme === "light" && id !== "light") {
    const custom = customs.find((item) => item.id === id);
    const check = custom ? (custom.colors as unknown as Record<string, string>) : builtInThemes[id];
    if (check?.background && isDarkBackground(check.background)) id = "light";
  }
  const custom = customs.find((item) => item.id === id);
  return custom ? (custom.colors as unknown as Record<string, string>) : builtInThemes[id] ?? (appTheme === "dark" ? darkTheme : lightTheme);
}

interface TerminalProps {
  sessionId: string;
  namespace?: string;
  pod?: string;
  container?: string;
  shell?: string;
  type?: TerminalType;
  onData?: (data: string) => void;
  onConnected?: () => void;
  onDisconnected?: () => void;
  className?: string;
}

const MAX_RECONNECT = 10;
const RECONNECT_BASE_DELAY = 1000;
const RECONNECT_MAX_DELAY = 30000;
const CLIENT_PING_INTERVAL = 25000;

/** Adds to the session's running recording, which says so when this filled it. */
function recordEntry(sessionId: string, type: "o" | "r", data: string): void {
  const snap = useTerminalStore.getState();
  const rec = snap.recordings.find((r) => r.sessionId === sessionId && !r.endedAt);
  if (!rec || !snap.addRecordingEntry(rec.id, type, data)) return;
  const ended = useTerminalStore.getState().recordings.find((r) => r.id === rec.id);
  if (ended) sayRecordingEnded(ended, true);
}

/** The text of a warning or error message; the server sends a string, or an object with a message. */
function payloadText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object" && typeof (payload as { message?: unknown }).message === "string") return (payload as { message: string }).message;
  return payload == null ? "" : JSON.stringify(payload);
}

/**
 * One of the server's messages ({"type": …, "payload": …}), or null for
 * text that isn't one, which the terminal shows as output.
 */
function serverMessage(data: string): { type: string; payload?: unknown } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const { type, payload } = parsed as { type?: unknown; payload?: unknown };
  return typeof type === "string" ? { type, payload } : null;
}

/** How a shell ended for good, so the tab stops trying again. */
type Ended =
  | { kind: "noShell"; shell: string; container?: string }
  | { kind: "refused"; refusal: ExecRefusal }
  | { kind: "failed" };

export function Terminal({
  sessionId,
  namespace,
  pod,
  container,
  shell,
  type = 'pod-exec',
  onData,
  onConnected,
  onDisconnected,
  className,
}: TerminalProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const webglAddonRef = useRef<WebglAddon | null>(null);
  const webLinksAddonRef = useRef<WebLinksAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  // Sends the open socket's input in pieces and in order (a paste over 1 MiB).
  const inputRef = useRef<InputSender | null>(null);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const closedByUserRef = useRef(false);
  // A command to type once the shell is up (an extensions file action).
  const runWhenReadyRef = useRef<ReturnType<typeof whenQuiet> | null>(null);
  const mountGenRef = useRef(0);
  const lineBufferRef = useRef<string>('');
  // The demo shell's current line.
  const demoLineRef = useRef<string>('');
  const isDemoRef = useRef(false);
  const demoExitedRef = useRef(false);
  const shellIntRef = useRef<ShellIntegrationManager | null>(null);
  // What goes into the tab's command history: lines the shell echoed or marked.
  const captureRef = useRef<CommandCapture | null>(null);
  const commandStartTimeRef = useRef<number | null>(null);

  const [searchVisible, setSearchVisible] = useState(false);
  const [bellFlash, setBellFlash] = useState(false);
  const bellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [isReconnecting, setIsReconnecting] = useState(false);
  // Set when trying again by itself won't help: no shell, the cluster refused the exec, or it failed.
  const [ended, setEnded] = useState<Ended | null>(null);
  // The session is over and nothing reconnects by itself (the shell exited,
  // Disconnect, or the retries ran out): Enter or Reconnect opens it again.
  const [over, setOver] = useState(false);
  const overRef = useRef(false);
  const reconnectRef = useRef<() => void>(() => {});
  // The typed error the socket sent before it closed.
  const seenRef = useRef<SeenError>(null);
  // The code the shell exited with, when the server said one before closing.
  const exitCodeRef = useRef<number | null>(null);
  // Whether KubeGlass runs in a cluster, when it stops (cluster info).
  const queryClient = useQueryClient();
  // Reconnect once the tab's container or shell has changed (a debug container, the shell the image has).
  const retryOnPropsRef = useRef(false);

  const rawTheme = useAppStore((s) => s.theme);
  const theme = resolveTheme(rawTheme);

  // Selective subscription: only fields that drive rendering or effects.
  // broadcastMode, broadcastTargets, bellStyle, and recordings are read
  // lazily via getState() inside callbacks to avoid re-renders on every
  // terminal I/O event during recording.
  const {
    globalFontSize,
    lineHeight,
    cursorStyle,
    cursorBlink,
    scrollbackLines,
    copyOnSelect,
    session,
    updateSession,
    registerTerminalInput,
    unregisterTerminalInput,
    registerTerminalClear,
    unregisterTerminalClear,
    registerTerminalInstance,
    unregisterTerminalInstance,
    registerTerminalSearchToggle,
    unregisterTerminalSearchToggle,
  } = useTerminalStore(useShallow((s) => ({
    globalFontSize: s.globalFontSize,
    lineHeight: s.lineHeight,
    cursorStyle: s.cursorStyle,
    cursorBlink: s.cursorBlink,
    scrollbackLines: s.scrollbackLines,
    copyOnSelect: s.copyOnSelect,
    session: s.sessions.find((sess) => sess.id === sessionId),
    updateSession: s.updateSession,
    registerTerminalInput: s.registerTerminalInput,
    unregisterTerminalInput: s.unregisterTerminalInput,
    registerTerminalClear: s.registerTerminalClear,
    unregisterTerminalClear: s.unregisterTerminalClear,
    registerTerminalInstance: s.registerTerminalInstance,
    unregisterTerminalInstance: s.unregisterTerminalInstance,
    registerTerminalSearchToggle: s.registerTerminalSearchToggle,
    unregisterTerminalSearchToggle: s.unregisterTerminalSearchToggle,
  })));

  const fontSize = session?.fontSize || globalFontSize;

  // Resolve background from active theme (custom > preset > system dark/light)
  const activeThemeId = useTerminalStore((s) => s.activeThemeId);
  const customThemes = useTerminalStore((s) => s.customThemes);
  const optionIsMeta = useTerminalStore((s) => s.optionIsMeta);
  const resolvedBg = (() => {
    const xt = resolveXtermTheme(theme, activeThemeId, customThemes);
    return (xt as { background?: string }).background ?? (theme === "dark" ? darkTheme.background : lightTheme.background);
  })();
  const termBg = resolvedBg;

  // Ref for scheduleReconnect - breaks the circular dependency between
  // connectWebSocket ↔ scheduleReconnect without violating exhaustive-deps.
  const scheduleReconnectRef = useRef<(gen: number) => void>(() => {});

  /** Ends the session for good until the user asks again, saying how. */
  const endSession = useCallback(() => {
    overRef.current = true;
    setOver(true);
    termRef.current?.writeln(`\x1b[90m   ${t("terminal.msg.pressEnterToReconnect")}\x1b[0m`);
  }, []);

  /**
   * Gives the terminal the keyboard, for a shell the user just opened,
   * unless they have started typing somewhere else meanwhile.
   */
  const focusTerminal = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && isTypingTarget(active) && !containerRef.current?.contains(active)) return;
    termRef.current?.focus();
  }, []);

  const handleBell = useCallback(() => {
    const currentBellStyle = useTerminalStore.getState().bellStyle;
    if (currentBellStyle === "visual") {
      setBellFlash(true);
      if (bellTimerRef.current) clearTimeout(bellTimerRef.current);
      bellTimerRef.current = setTimeout(() => setBellFlash(false), 150);
    } else if (currentBellStyle === "sound") {
      try {
        const ctx = new AudioContext();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.frequency.value = 800;
        gain.gain.value = 0.1;
        osc.start();
        osc.stop(ctx.currentTime + 0.1);
        osc.onended = () => ctx.close();
      } catch (e) {
        // Audio not available
        if (import.meta.env.DEV) console.warn('Terminal bell audio unavailable', e);
      }
    }
  }, []);

  const sendToWs = useCallback((data: string) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) inputRef.current?.push(data);
  }, []);

  const connectWebSocket = useCallback((gen: number) => {
    // Abort early if the component was already unmounted (StrictMode cleanup
    // or rapid re-mount). Without this guard the WebSocket is created then
    // immediately closed in cleanup, producing a "WebSocket is closed before
    // the connection is established" console warning.
    if (closedByUserRef.current) return;
    if (gen !== mountGenRef.current) return;

    if (type === 'local-shell') {
      // Local shell doesn't need pod/namespace
    } else if (!namespace || !pod) {
      termRef.current?.writeln(`\x1b[33m ⚠ ${t("terminal.msg.noPod")}\x1b[0m \x1b[90m${t("terminal.msg.noPodHint")}\x1b[0m`);
      return;
    }

    let url: string;
    // A shell stays on the cluster it was opened on, whichever the tab shows now.
    const cluster = useTerminalStore.getState().sessions.find((s) => s.id === sessionId)?.clusterContext;

    if (type === 'local-shell') {
      const shellParams = new URLSearchParams();
      // If the user disabled shell colorization in settings, tell the backend
      // to set KUBEGLASS_NO_SHELL_INIT=1 so the user's own RC config is used.
      if (!useAppStore.getState().terminalShellColorize) {
        shellParams.set("noColorInit", "1");
      }
      // Pass the configured start directory so the shell opens there.
      const startDir = useAppStore.getState().localShellStartDir;
      if (startDir) {
        shellParams.set("startDir", startDir);
      }
      // kubectl in the shell starts on the cluster you have open.
      const cluster = useAppStore.getState().currentContext;
      if (cluster) shellParams.set("cluster", cluster);
      // With tmux on the server, the same tab finds its shell again after a reload.
      shellParams.set("tab", sessionId);
      url = wsUrl("/ws/local-shell", shellParams);
    } else {
      // Validate K8s resource names before assembling the WebSocket URL to
      // prevent injection through malicious namespace/pod/container values.
      const k8sNameRe = /^[a-z0-9]([a-z0-9\-.]*[a-z0-9])?$/;
      const maxLen = 253;
      const check = (label: string, v: string | undefined): boolean => {
        if (!v) return true; // handled by the earlier null-guard
        if (v.length > maxLen || !k8sNameRe.test(v)) {
          termRef.current?.writeln(`\x1b[31m ✗ ${t("terminal.msg.invalid", { field: label, value: v.slice(0, 80) })}\x1b[0m`);
          return false;
        }
        return true;
      };
      if (!check("namespace", namespace) || !check("pod", pod) || !check("container", container)) {
        return;
      }

      const params = new URLSearchParams();
      params.set("namespace", namespace ?? "");
      params.set("pod", pod ?? "");
      if (container) params.set("container", container);
      if (shell) params.set("command", shell);
      url = wsUrl("/ws/exec", params, { cluster });
    }

    if (reconnectAttemptRef.current === 0) {
      const connecting = type === 'local-shell'
        ? t("terminal.msg.connectingLocal")
        : type === 'node-shell'
          ? t("terminal.msg.connectingNode", { pod: pod ?? '' })
          : t("terminal.msg.connectingPod", { pod: pod ?? '' });
      termRef.current?.writeln(`\x1b[90m › ${connecting}\x1b[0m`);
    }

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      /* WebSocket constructor threw - likely an invalid URL or browser restriction */
      termRef.current?.writeln(`\x1b[31m  ${t("terminal.msg.wsFailed")}\x1b[0m`);
      return;
    }

    ws.binaryType = "arraybuffer";
    const sender = new InputSender((piece) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify({ type: "terminal_input", sessionID: sessionId, payload: piece }));
      return true;
    });
    inputRef.current = sender;
    // The shell's output comes as bytes; a character split between two
    // messages is decoded once both have come.
    const decoder = new TextDecoder();
    let opened = false;
    // The server opens the socket before it starts the shell, and refuses a
    // shell by closing it (after an error, or at once with a 44xx code), so
    // the line goes above the shell's first output, not on open.
    let saidConnected = false;
    const sayConnected = () => {
      if (saidConnected) return;
      saidConnected = true;
      termRef.current?.writeln(`\x1b[32m ✓ ${t("common.connected")}\x1b[0m`);
    };

    ws.onopen = () => {
      if (gen !== mountGenRef.current) { ws.close(); return; }
      opened = true;
      // A new shell: the last one's line in progress and shell integration don't carry over.
      captureRef.current?.reset();
      seenRef.current = null;
      exitCodeRef.current = null;
      reconnectAttemptRef.current = 0;
      setIsReconnecting(false);
      updateSession(sessionId, { connected: true, disconnected: false });
      onConnected?.();
      // A shell the user just opened or reconnected takes the keyboard; one
      // that reconnected by itself, or a dock tab restored on load, doesn't.
      if (focusOnConnect.delete(sessionId)) focusTerminal();

      // Send initial terminal dimensions
      const term = termRef.current;
      if (term) {
        ws.send(
          JSON.stringify({
            type: "terminal_resize",
            payload: { cols: term.cols, rows: term.rows },
          })
        );
      }

      // A tab opened for an extensions file command types it once the shell has started.
      const toRun = type === "local-shell" ? takeCommandToRun(sessionId) : undefined;
      if (toRun) {
        runWhenReadyRef.current = whenQuiet(() => sender.push(`${toRun}\r`));
      }

      // Client-side keepalive: send a lightweight ping to keep proxies
      // and load balancers from closing idle connections. Also detects
      // stale connections when the server stops responding.
      if (pingTimerRef.current) clearInterval(pingTimerRef.current);
      pingTimerRef.current = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: "ping" }));
          } catch {
            // Send failed - connection is dead. The onclose handler will
            // fire and schedule a reconnect.
          }
        }
      }, CLIENT_PING_INTERVAL);
    };

    /** The shell's output: to the terminal, through shell integration, and into a recording. */
    const showOutput = (output: string) => {
      // Empty output shows nothing, and isn't the shell answering yet.
      if (!output) return;
      runWhenReadyRef.current?.output();
      let text = output;
      // Shell integration: the recording gets the text without OSC 133; the
      // terminal gets it with, for the command blocks and the command history
      // (attachShellIntegration, lib/terminal/command-capture).
      if (shellIntRef.current) text = ShellIntegrationManager.strip(text);
      sayConnected();
      termRef.current?.write(output);
      // Record output - read lazily to avoid re-subscriptions
      recordEntry(sessionId, "o", text);
    };

    ws.onmessage = (event) => {
      // Output is a binary message of the bytes the shell wrote
      // (internal/ws TerminalSession.Write); the server's other messages are JSON.
      if (typeof event.data !== "string") {
        showOutput(decoder.decode(new Uint8Array(event.data as ArrayBuffer), { stream: true }));
        return;
      }
      const msg = serverMessage(event.data);
      if (!msg) {
        // Text that isn't one of the server's messages is output as it is.
        sayConnected();
        termRef.current?.write(event.data);
        return;
      }
      if (msg.type === "terminal_bell") {
        handleBell();
        return;
      }
      if (msg.type === "terminal_meta") {
        // The container the server chose (the pod's default) for a tab that named none.
        const chosen = (msg.payload as { container?: string } | undefined)?.container;
        const current = useTerminalStore.getState().sessions.find((s) => s.id === sessionId);
        if (chosen && current && !current.container) updateSession(sessionId, { container: chosen });
        return;
      }
      if (msg.type === "terminal_exit") {
        // The shell ran and exited with a code other than 0; the close that follows says so.
        const code = (msg.payload as { code?: unknown } | null | undefined)?.code;
        exitCodeRef.current = typeof code === "number" ? code : null;
        return;
      }
      if (msg.type === "terminal_idle_warning") {
        const warning = noticeText(msg.payload)?.text ?? payloadText(msg.payload);
        if (warning) termRef.current?.writeln(`\r\n\x1b[33m ⚠ ${warning}\x1b[0m`);
        return;
      }
      if (msg.type === "error" && isNoShell(msg.payload)) {
        // Nothing to try again: the tab says what else there is to do.
        seenRef.current = "noShell";
        setEnded({ kind: "noShell", shell: msg.payload.shell ?? "", container: msg.payload.container || undefined });
        return;
      }
      if (msg.type === "error" && isExecRefusal(msg.payload)) {
        // The cluster refused the exec: the tab says why and what can help.
        seenRef.current = "refused";
        setEnded({ kind: "refused", refusal: msg.payload });
        return;
      }
      // A code the tab words: the session closed, or the exec failed.
      const notice = msg.type === "error" ? noticeText(msg.payload) : undefined;
      if (notice) {
        termRef.current?.writeln(`\r\n\x1b[31m ✖ ${notice.text}\x1b[0m${notice.hint ? ` \x1b[90m${notice.hint}\x1b[0m` : ""}`);
        return;
      }
      if (msg.type === "error") {
        const errText = payloadText(msg.payload);
        // Parse error messages for user-friendly display
        const lower = errText.toLowerCase();
        if (lower.includes('forbidden') || lower.includes('unauthorized') || lower.includes('rbac')) {
          termRef.current?.writeln(`\r\n\x1b[31m ✖ ${t("terminal.msg.accessDenied")}\x1b[0m \x1b[90m${t("terminal.msg.noExec")}\x1b[0m`);
        } else if (lower.includes('not found') || lower.includes('does not exist')) {
          termRef.current?.writeln(`\r\n\x1b[31m ✖ ${t("terminal.msg.podNotFound")}\x1b[0m \x1b[90m${t("terminal.msg.podGone")}\x1b[0m`);
        } else if (lower.includes('timeout') || lower.includes('timed out')) {
          termRef.current?.writeln(`\r\n\x1b[31m ✖ ${t("terminal.msg.timedOut")}\x1b[0m \x1b[90m${t("terminal.msg.timedOutHint")}\x1b[0m`);
        } else {
          termRef.current?.writeln(`\r\n\x1b[31m ✖ ${errText}\x1b[0m`);
        }
        return;
      }
      // A message this tab doesn't know (a newer server's): nothing to show.
      // eslint-disable-next-line no-console -- development only
      if (import.meta.env.DEV) console.debug("Terminal message of an unknown type, ignored:", msg.type);
    };

    ws.onclose = (event) => {
      sender.stop();
      if (gen !== mountGenRef.current) return;
      runWhenReadyRef.current?.cancel();
      // Stop client-side keepalive.
      if (pingTimerRef.current) { clearInterval(pingTimerRef.current); pingTimerRef.current = null; }
      updateSession(sessionId, { connected: false, disconnected: true });
      onDisconnected?.();
      if (closedByUserRef.current) return;

      // Parse close code for user-friendly messages (non-recoverable errors).
      const refusal = wsRefusal(event);
      if (refusal?.kind === "readOnly") {
        // The cluster the URL marked: a pod's, or for the local shell the tab's.
        const { currentContext, clusterMarks } = useAppStore.getState();
        const target = (type !== "local-shell" && cluster) || currentContext;
        termRef.current?.writeln(marksFor(target, clusterMarks?.[target]).readOnly
          ? `\x1b[31m ✖ ${t("terminal.msg.readOnlyMarked", { cluster: target })}\x1b[0m \x1b[90m${t("terminal.msg.readOnlyMarkedHint")}\x1b[0m`
          : `\x1b[31m ✖ ${t("terminal.msg.readOnlyServer")}\x1b[0m`);
        return;
      }
      if (refusal?.kind === "context") {
        // The tab moves to the session's cluster; the retry below finds it there.
        const moved = refusal.cluster ? t("terminal.msg.clusterChanged", { cluster: refusal.cluster }) : t("terminal.msg.clusterChangedUnnamed");
        termRef.current?.writeln(`\r\n\x1b[33m ⚠ ${moved}\x1b[0m`);
        scheduleReconnectRef.current(gen);
        return;
      }
      if (event.code === WS_CLOSE_FORBIDDEN || event.reason?.toLowerCase().includes('forbidden') || event.reason?.toLowerCase().includes('rbac')) {
        const { text, hint } = forbiddenMessage(refusal, useAppStore.getState().impersonation?.user ?? "");
        termRef.current?.writeln(`\x1b[31m ✖ ${text}\x1b[0m \x1b[90m${hint}\x1b[0m`);
        // Its remedy is a restart of KubeGlass, after which Enter opens it again.
        if (localShellIsOff(refusal)) endSession();
        return;
      }
      const outcome = closeOutcome(event.code, opened, seenRef.current, event.reason);
      // Two session cookies: the advice shows over the app (wsRefusal raised
      // it); a sign-in wouldn't help, and neither would a retry.
      if (outcome === "cookieConflict") {
        setIsReconnecting(false);
        return;
      }
      // The tab's cluster left the kubeconfig: no pod of it can be reached.
      if (outcome === "clusterGone") {
        setIsReconnecting(false);
        const gone = (type !== "local-shell" && cluster) || useAppStore.getState().currentContext;
        termRef.current?.writeln(`\x1b[31m ✖ ${t("terminal.msg.clusterGone", { cluster: gone })}\x1b[0m \x1b[90m${t("terminal.msg.clusterGoneHint")}\x1b[0m`);
        return;
      }
      // Signing out in this tab: the page is on its way to the sign-in page, and the shell needn't say so.
      if (outcome === "signedOut" && signingOutHere()) {
        setIsReconnecting(false);
        return;
      }
      // The sign-in ended (oidc and token modes), or the person signed out
      // in another tab: no socket opens until they sign in again.
      if (outcome === "signIn" || outcome === "signedOut") {
        setIsReconnecting(false);
        setEnded({ kind: "refused", refusal: { code: outcome === "signedOut" ? "signed_out" : "sign_in_required" } });
        return;
      }
      // The cluster refused the exec, and the tab already says why.
      if (outcome === "refused") {
        setIsReconnecting(false);
        return;
      }
      // The image has no shell: the tab shows why and what else to do.
      if (outcome === "noShell") {
        setIsReconnecting(false);
        if (seenRef.current !== "noShell") setEnded({ kind: "noShell", shell: "" });
        return;
      }
      // The exec failed and the error before this said why; trying again is the user's call.
      if (outcome === "failed") {
        setIsReconnecting(false);
        setEnded({ kind: "failed" });
        return;
      }
      // Clean close initiated by the server (normal exit, `exit` command).
      if (outcome === "ended") {
        const code = exitCodeRef.current;
        exitCodeRef.current = null;
        // 1001 is KubeGlass going away (Ctrl-C at its terminal, a restart),
        // unless the shell said it exited: the cluster chip learns it now,
        // and the tab says it rather than that the session ended.
        if (event.code === 1001 && code === null) {
          checkConnectionSoon();
          void kubeGlassStopped().then((stopped) => {
            if (gen !== mountGenRef.current || closedByUserRef.current) return;
            if (!stopped) {
              termRef.current?.writeln(`\r\n\x1b[90m ■ ${t("terminal.msg.sessionEnded")}\x1b[0m`);
              endSession();
              return;
            }
            // In a cluster it comes back by itself (a rolling update); on a computer someone starts it.
            const inCluster = queryClient.getQueryData<ClusterInfo>(["cluster-info"])?.isInCluster === true;
            const hint = t(inCluster ? "terminal.msg.kubeGlassStoppedInClusterHint" : "terminal.msg.kubeGlassStoppedHint");
            termRef.current?.writeln(`\r\n\x1b[33m ⚠ ${t("terminal.msg.kubeGlassStopped")}\x1b[0m \x1b[90m${hint}\x1b[0m`);
            overRef.current = true;
            setOver(true);
          });
          return;
        }
        const line = code === 137 ? t("terminal.msg.shellKilled") : code ? t("terminal.msg.shellExited", { code }) : t("terminal.msg.sessionEnded");
        termRef.current?.writeln(`\r\n\x1b[90m ■ ${line}\x1b[0m`);
        endSession();
        return;
      }

      // Unexpected close - schedule automatic reconnect. KubeGlass may have
      // stopped: the cluster chip shouldn't wait for its next check.
      checkConnectionSoon();
      if (opened) {
        termRef.current?.writeln(`\r\n\x1b[33m ⚠ ${t("terminal.msg.connectionLost")}\x1b[0m`);
      }
      scheduleReconnectRef.current(gen);
    };

    ws.onerror = () => {};

    wsRef.current = ws;
  }, [sessionId, namespace, pod, container, shell, type, updateSession, onConnected, onDisconnected, handleBell, endSession, focusTerminal, queryClient]);

  const scheduleReconnect = useCallback((gen: number) => {
    if (closedByUserRef.current) return;
    if (gen !== mountGenRef.current) return;
    if (reconnectAttemptRef.current >= MAX_RECONNECT) {
      setIsReconnecting(false);
      termRef.current?.writeln(`\x1b[31m ✖ ${t("terminal.msg.couldNotConnect")}\x1b[0m \x1b[90m${t("terminal.msg.reconnectHint")}\x1b[0m`);
      overRef.current = true;
      setOver(true);
      return;
    }
    setIsReconnecting(true);
    reconnectAttemptRef.current += 1;
    // Exponential backoff with jitter: base * 2^(attempt-1) + random jitter
    const expDelay = Math.min(RECONNECT_BASE_DELAY * Math.pow(2, reconnectAttemptRef.current - 1), RECONNECT_MAX_DELAY);
    const jitter = Math.random() * expDelay * 0.3;
    const delay = Math.round(expDelay + jitter);
    termRef.current?.writeln(
      `\x1b[90m › ${t("terminal.msg.reconnecting", { attempt: reconnectAttemptRef.current, max: MAX_RECONNECT })}\x1b[0m`
    );
    reconnectTimerRef.current = setTimeout(() => {
      connectWebSocket(gen);
    }, delay);
  }, [connectWebSocket]);

  // Keep ref in sync so connectWebSocket's onclose always calls the latest version.
  useEffect(() => { scheduleReconnectRef.current = scheduleReconnect; }, [scheduleReconnect]);

  useEffect(() => {
    if (!containerRef.current) return;

    closedByUserRef.current = false;
    reconnectAttemptRef.current = 0;
    const gen = ++mountGenRef.current;

    // Phase 4: Resolve active theme - custom or built-in preset, with fallback
    const storeSnap = useTerminalStore.getState();
    const xtermTheme = resolveXtermTheme(
      theme,
      storeSnap.activeThemeId,
      storeSnap.customThemes,
    );

    const term = new XTerm({
      theme: xtermTheme,
      fontFamily: "'JetBrains Mono', 'Fira Code', 'Menlo', monospace",
      fontSize,
      lineHeight,
      cursorBlink,
      cursorStyle,
      allowTransparency: false,
      allowProposedApi: true,
      scrollback: scrollbackLines,
      macOptionIsMeta: storeSnap.optionIsMeta,
    });

    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    const unicode11 = new Unicode11Addon();

    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    term.loadAddon(unicode11);
    const webLinksAddon = new WebLinksAddon();
    term.loadAddon(webLinksAddon);
    webLinksAddonRef.current = webLinksAddon;

    term.unicode.activeVersion = "11";

    // Phase 4: Smart selection - configure word separators for k8s names
    configureSmartSelection(term, "kubernetes");

    term.open(containerRef.current);

    // Statuses in command output in color; read on every write, so the setting applies at once.
    const statusColors = attachStatusColors(term, () => useTerminalStore.getState().colorStatuses !== false);

    // Phase 4: Shell integration (OSC 133)
    const shellMgr = new ShellIntegrationManager();
    shellIntRef.current = shellMgr;

    // The command history as the prompt came, to tell the line typed for the command that runs next.
    let historyAtPrompt: readonly string[] | undefined;
    shellMgr.on("prompt-start", () => {
      historyAtPrompt = useTerminalStore.getState().commandHistory[sessionId];
    });
    // A command runs from OSC 133 C on; B ends the prompt, before the typing.
    shellMgr.on("output-start", () => {
      commandStartTimeRef.current = Date.now();
    });

    shellMgr.on("command-end", (ended) => {
      const store = useTerminalStore.getState();
      const history = store.commandHistory[sessionId];
      const command = ended.command ?? (history !== historyAtPrompt ? history?.[0] : undefined);
      const block = command ? { ...ended, command } : ended;
      store.addCommandBlock(sessionId, block);

      // Phase 4: Desktop notification for long-running commands
      if (
        store.notifyOnCompletion &&
        hasNotificationPermission() &&
        commandStartTimeRef.current != null &&
        block.exitCode != null
      ) {
        const duration = (Date.now() - commandStartTimeRef.current) / 1000;
        // Focused: KubeGlass is the window in front and its tab shows.
        if (shouldNotify(!document.hidden && document.hasFocus(), duration, store.notifyThresholdSeconds)) {
          notifyCommandComplete(block.command, block.exitCode, duration);
        }
      }
      commandStartTimeRef.current = null;

    });

    // Try WebGL addon - stored in ref for explicit GPU context release
    try {
      const webglAddon = new WebglAddon();
      webglAddon.onContextLoss(() => {
        webglAddon.dispose();
        webglAddonRef.current = null;
      });
      term.loadAddon(webglAddon);
      webglAddonRef.current = webglAddon;
    } catch (e) {
      // WebGL not available
      if (import.meta.env.DEV) console.warn('WebGL renderer not available, falling back to canvas', e);
    }

    fitShown(fitAddon, containerRef.current);

    // The command history takes lines the user typed at the shell's prompt
    // and the shell echoed and ran (lib/terminal/command-capture): the user's
    // keys and pastes, never xterm's replies to the output or the screen's text.
    const capture = attachCommandCapture(term, (command) => {
      const snap = useTerminalStore.getState();
      snap.addCommandToHistory(sessionId, command);
      snap.addRecentCommand(command);
    });
    captureRef.current = capture;
    // After the capture's OSC 133 handler, so both see each mark.
    const shellMarks = attachShellIntegration(term, shellMgr);
    // onKey comes just before the onData of the same key.
    let lastKey: string | null = null;
    term.onKey(({ key }) => {
      lastKey = key;
    });
    // On a Mac, Option+Left and Option+Right go back and forward a word, as
    // in Terminal.app (lib/terminal/alt-keys). They go in as typed keys.
    term.attachCustomKeyEventHandler((e) => {
      const sequence = altKeySequence(e);
      if (sequence === undefined) return true;
      e.preventDefault();
      lastKey = sequence;
      term.input(sequence, true);
      return false;
    });

    term.onData((data) => {
      const source = inputSource(lastKey, data);
      lastKey = null;
      onData?.(data);

      // In demo mode the dedicated demo handler below manages echoing,
      // line buffer, and command history. Skip the real-WS path.
      if (isDemoRef.current) return;

      // After the session ended, Enter opens it again; nothing else goes anywhere.
      if (overRef.current) {
        if (data === "\r") reconnectRef.current();
        return;
      }

      sendToWs(data);

      // Broadcast - read lazily to avoid re-subscriptions. A recording keeps
      // what the shell shows, not the keys (lib/terminal SessionRecorder).
      const snap = useTerminalStore.getState();

      // Broadcast: typed in one of the shells picked, it is typed in the others.
      if (snap.broadcastMode && snap.broadcastTargets.includes(sessionId)) {
        snap.broadcastTargets.forEach((targetId) => {
          if (targetId !== sessionId) {
            const cb = terminalInputCallbacks[targetId];
            if (cb) cb(data);
          }
        });
      }

      if (source === "key") capture.key(data);
      else if (source === "text") capture.text(data);
    });

    // Wire terminal resize to backend, and into a recording
    term.onResize(({ cols, rows }) => {
      recordEntry(sessionId, "r", `${cols}x${rows}`);
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({ type: "terminal_resize", payload: { cols, rows } })
        );
      }
    });

    // Bell handler
    term.onBell(() => handleBell());

    // Track scroll position for command block gutter
    term.onScroll((offset) => setScrollOffset(offset));

    termRef.current = term;
    fitAddonRef.current = fitAddon;
    searchAddonRef.current = searchAddon;
    registerTerminalInstance(sessionId, term);

    // Connect to backend.
    // Deferred via queueMicrotask so that React StrictMode's synchronous
    // unmount-then-remount cycle runs cleanup *before* the WebSocket is
    // created.  Without this the first mount opens a socket, cleanup
    // immediately closes it (producing "WebSocket is closed before the
    // connection is established"), and the second mount opens another.
    queueMicrotask(() => {
      if (isDemoMode()) {
        // Simulated interactive shell for demo mode
        updateSession(sessionId, { connected: true, disconnected: false });
        onConnected?.();
        const promptUser = type === "local-shell" ? "kubeglass" : (pod ?? "pod");
        const hostname = type === "node-shell" ? (pod ?? "node") : (namespace ?? "default");
        const prompt = `\x1b[1;32m${promptUser}\x1b[0m@\x1b[1;34m${hostname}\x1b[0m:\x1b[1;36m~\x1b[0m$ `;

        term.writeln("\x1b[32m ✓ Connected\x1b[0m \x1b[90m(demo mode)\x1b[0m");
        term.writeln("");

        // Show some realistic output on first connect
        const demoOutput = [
          `Last login: ${new Date(Date.now() - 3600_000).toUTCString()} from 10.0.1.5`,
          "\x1b[90mType 'help' for a list of available commands.\x1b[0m",
          "",
        ];
        demoOutput.forEach((line) => term.writeln(line));
        term.write(prompt);
        // A shell the user just opened takes the keyboard, as a real one does once its socket opens.
        if (focusOnConnect.delete(sessionId)) focusTerminal();

        // Simulated command responses - supports exact match, prefix match,
        // and normalized variants (e.g. "ls -la" -> "ls" handler).
        const DEMO_COMMANDS: Record<string, string[]> = {
          "ls": [
            "\x1b[1;34mbin\x1b[0m   \x1b[1;34metc\x1b[0m   \x1b[1;34mhome\x1b[0m  \x1b[1;34mlib\x1b[0m   \x1b[1;34mmnt\x1b[0m   \x1b[1;34mproc\x1b[0m  \x1b[1;34mrun\x1b[0m   \x1b[1;34msrv\x1b[0m   \x1b[1;34mtmp\x1b[0m   \x1b[1;34mvar\x1b[0m",
            "\x1b[1;34mboot\x1b[0m  \x1b[1;34mdev\x1b[0m   \x1b[1;34mlib64\x1b[0m \x1b[1;34mmedia\x1b[0m \x1b[1;34mopt\x1b[0m   \x1b[1;34mroot\x1b[0m  \x1b[1;34msbin\x1b[0m  \x1b[1;34msys\x1b[0m   \x1b[1;34musr\x1b[0m",
          ],
          "ls -la": [
            "total 68",
            "drwxr-xr-x   1 root root 4096 Mar  1 08:00 \x1b[1;34m.\x1b[0m",
            "drwxr-xr-x   1 root root 4096 Mar  1 08:00 \x1b[1;34m..\x1b[0m",
            "-rw-r--r--   1 root root 3106 Oct 15 17:25 .bashrc",
            "-rw-r--r--   1 root root  161 Oct 15 17:25 .profile",
            "drwxr-xr-x   2 root root 4096 Jan  1 00:00 \x1b[1;34mbin\x1b[0m",
            "drwxr-xr-x   2 root root 4096 Jan  1 00:00 \x1b[1;34mboot\x1b[0m",
            "drwxr-xr-x   5 root root  380 Mar  9 12:00 \x1b[1;34mdev\x1b[0m",
            "drwxr-xr-x  45 root root 4096 Mar  1 08:00 \x1b[1;34metc\x1b[0m",
            "drwxr-xr-x   2 root root 4096 Jan  1 00:00 \x1b[1;34mhome\x1b[0m",
            "drwxr-xr-x   8 root root 4096 Jan  1 00:00 \x1b[1;34mlib\x1b[0m",
            "drwxr-xr-x   2 root root 4096 Jan  1 00:00 \x1b[1;34mlib64\x1b[0m",
            "drwxr-xr-x   2 root root 4096 Jan  1 00:00 \x1b[1;34mmnt\x1b[0m",
            "drwxr-xr-x   2 root root 4096 Jan  1 00:00 \x1b[1;34mopt\x1b[0m",
            "dr-xr-xr-x 200 root root    0 Mar  9 12:00 \x1b[1;34mproc\x1b[0m",
            "drwx------   3 root root 4096 Mar  1 08:00 \x1b[1;34mroot\x1b[0m",
            "drwxr-xr-x   2 root root 4096 Jan  1 00:00 \x1b[1;34msrv\x1b[0m",
            "drwxr-xr-x   2 root root 4096 Jan  1 00:00 \x1b[1;34mtmp\x1b[0m",
            "drwxr-xr-x  10 root root 4096 Jan  1 00:00 \x1b[1;34musr\x1b[0m",
            "drwxr-xr-x  11 root root 4096 Jan  1 00:00 \x1b[1;34mvar\x1b[0m",
          ],
          "ls -l": [], // handled by alias below
          "ls -al": [], // alias for ls -la
          "ls -lah": [], // alias for ls -la
          "ll": [], // alias for ls -la
          "whoami": ["root"],
          "hostname": [hostname],
          "uname -a": [`Linux ${hostname} 5.15.0-91-generic #101-Ubuntu SMP x86_64 GNU/Linux`],
          "uname": ["Linux"],
          "uname -r": ["5.15.0-91-generic"],
          "cat /etc/os-release": [
            'PRETTY_NAME="Ubuntu 22.04.3 LTS"',
            'NAME="Ubuntu"',
            'VERSION_ID="22.04"',
            'VERSION="22.04.3 LTS (Jammy Jellyfish)"',
          ],
          "echo $SHELL": ["/bin/bash"],
          "echo $HOME": ["/root"],
          "echo $PATH": ["/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"],
          "echo $USER": ["root"],
          "which kubectl": ["/usr/local/bin/kubectl"],
          "which helm": ["/usr/local/bin/helm"],
          "which docker": ["/usr/bin/docker"],
          "which bash": ["/bin/bash"],
          "type kubectl": ["kubectl is /usr/local/bin/kubectl"],
          "date": [new Date().toUTCString()],
          "uptime": [` ${new Date().toTimeString().slice(0,8)} up 42 days, 7:13,  1 user,  load average: 0.48, 0.62, 0.55`],
          "df -h": [
            "Filesystem      Size  Used Avail Use% Mounted on",
            "/dev/root        50G   18G   30G  38% /",
            "tmpfs           7.8G     0  7.8G   0% /dev/shm",
            "/dev/sda1       974M  130M  778M  15% /boot",
          ],
          "free -h": [
            "              total        used        free      shared  buff/cache   available",
            "Mem:           15Gi       8.2Gi       2.1Gi       312Mi       5.1Gi       6.8Gi",
            "Swap:            0B          0B          0B",
          ],
          "free": [
            "              total        used        free      shared  buff/cache   available",
            "Mem:       16384000     8601600     2201600      319488     5363712     7168000",
            "Swap:             0           0           0",
          ],
          "ps aux": [
            "USER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND",
            "root         1  0.0  0.0   2456  1536 ?        Ss   Jan01   0:03 /sbin/init",
            "root        12  0.0  0.0      0     0 ?        S    Jan01   0:00 [rcu_sched]",
            "root       156  0.1  0.2 1843792 34560 ?       Ssl  Jan01  42:17 /usr/bin/kubelet",
            "root       203  0.0  0.1 714564  18432 ?       Ssl  Jan01   8:45 /usr/bin/containerd",
            "root       512  0.0  0.0  10648  3200 pts/0    Ss   08:00   0:00 /bin/bash",
            "root       934  0.0  0.0  11920  3456 pts/0    R+   08:42   0:00 ps aux",
          ],
          "ps aux | head": [
            "USER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND",
            "root         1  0.0  0.0   2456  1536 ?        Ss   Jan01   0:03 /sbin/init",
            "root        12  0.0  0.0      0     0 ?        S    Jan01   0:00 [rcu_sched]",
            "root       156  0.1  0.2 1843792 34560 ?       Ssl  Jan01  42:17 /usr/bin/kubelet",
            "root       203  0.0  0.1 714564  18432 ?       Ssl  Jan01   8:45 /usr/bin/containerd",
          ],
          "ps": [
            "  PID TTY          TIME CMD",
            "  512 pts/0    00:00:00 bash",
            "  938 pts/0    00:00:00 ps",
          ],
          "env": [
            "KUBERNETES_SERVICE_HOST=10.96.0.1",
            "KUBERNETES_SERVICE_PORT=443",
            `HOSTNAME=${hostname}`,
            "HOME=/root",
            "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "TERM=xterm-256color",
            "LANG=en_US.UTF-8",
            "SHELL=/bin/bash",
            "KUBERNETES_PORT=tcp://10.96.0.1:443",
            "KUBECONFIG=/root/.kube/config",
          ],
          "env | head": [
            "KUBERNETES_SERVICE_HOST=10.96.0.1",
            "KUBERNETES_SERVICE_PORT=443",
            `HOSTNAME=${hostname}`,
            "HOME=/root",
            "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "TERM=xterm-256color",
          ],
          "id": ["uid=0(root) gid=0(root) groups=0(root)"],
          "pwd": ["/root"],
          "head -1 /etc/passwd": ["root:x:0:0:root:/root:/bin/bash"],
          "cat /etc/hostname": [hostname],
          "ip addr": [
            "1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN group default qlen 1000",
            "    inet 127.0.0.1/8 scope host lo",
            "2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc pfifo_fast state UP group default qlen 1000",
            "    inet 10.244.1.12/24 brd 10.244.1.255 scope global eth0",
          ],
          "ifconfig": [
            "eth0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500",
            "        inet 10.244.1.12  netmask 255.255.255.0  broadcast 10.244.1.255",
            "        ether 02:42:ac:11:00:02  txqueuelen 0  (Ethernet)",
            "",
            "lo: flags=73<UP,LOOPBACK,RUNNING>  mtu 65536",
            "        inet 127.0.0.1  netmask 255.0.0.0",
          ],
          "netstat -tlnp": [
            "Active Internet connections (only servers)",
            "Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name",
            "tcp        0      0 0.0.0.0:8080            0.0.0.0:*               LISTEN      1/api-gateway",
            "tcp        0      0 0.0.0.0:3000            0.0.0.0:*               LISTEN      1/user-service",
          ],
          "ss -tlnp": [
            "State      Recv-Q Send-Q Local Address:Port    Peer Address:Port  Process",
            "LISTEN     0      128    0.0.0.0:8080          0.0.0.0:*          users:((\"api-gateway\",pid=1,fd=3))",
            "LISTEN     0      128    0.0.0.0:3000          0.0.0.0:*          users:((\"node\",pid=1,fd=5))",
          ],
          "top -bn1 | head -5": [
            `top - ${new Date().toTimeString().slice(0,8)} up 42 days,  7:13,  1 user,  load average: 0.48, 0.62, 0.55`,
            "Tasks: 127 total,   1 running, 126 sleeping,   0 stopped,   0 zombie",
            "%Cpu(s):  2.3 us,  1.1 sy,  0.0 ni, 96.2 id,  0.2 wa,  0.0 hi,  0.2 si,  0.0 st",
            "MiB Mem :  15360.0 total,   2150.0 free,   8396.0 used,   4814.0 buff/cache",
            "MiB Swap:      0.0 total,      0.0 free,      0.0 used.   6860.0 avail Mem",
          ],
          "curl -s localhost:8080/health": ['{"status":"ok","uptime":"42d 7h 13m"}'],
          "curl -s localhost:8080/healthz": ['{"status":"ok"}'],
          "wget --version | head -1": ["GNU Wget 1.21.2 built on linux-gnu."],
          "kubectl get svc": [], // alias for services
          "kubectl get services": [
            "NAME               TYPE        CLUSTER-IP      EXTERNAL-IP   PORT(S)    AGE",
            "kubernetes         ClusterIP   10.96.0.1       <none>        443/TCP    90d",
            "api-gateway        ClusterIP   10.96.45.12     <none>        8080/TCP   3d",
            "user-service       ClusterIP   10.96.102.7     <none>        3000/TCP   7d",
          ],
          "kubectl get namespaces": [
            "NAME              STATUS   AGE",
            "default           Active   90d",
            "kube-system       Active   90d",
            "kube-public       Active   90d",
            "monitoring        Active   45d",
            "ingress-nginx     Active   60d",
          ],
          "kubectl get ns": [], // alias for namespaces
          "kubectl get secrets": [
            "NAME                  TYPE                                  DATA   AGE",
            "default-token-x4k2m  kubernetes.io/service-account-token   3      90d",
            "db-credentials        Opaque                                2      30d",
            "tls-cert              kubernetes.io/tls                     2      15d",
          ],
          "kubectl get configmaps": [
            "NAME               DATA   AGE",
            "kube-root-ca.crt   1      90d",
            "app-config         4      3d",
          ],
          "kubectl get cm": [], // alias for configmaps
          "kubectl get ingress": [
            "NAME          CLASS   HOSTS               ADDRESS       PORTS     AGE",
            "api-ingress   nginx   api.kubeglass.dev   10.0.1.100   80, 443   3d",
          ],
          "kubectl get ing": [], // alias for ingress
          "kubectl get pvc": [
            "NAME             STATUS   VOLUME                                     CAPACITY   ACCESS MODES   STORAGECLASS   AGE",
            "postgres-data    Bound    pvc-a1b2c3d4-e5f6-7890-abcd-ef1234567890   10Gi       RWO            standard       30d",
          ],
          "kubectl get pv": [
            "NAME                                       CAPACITY   ACCESS MODES   RECLAIM POLICY   STATUS   CLAIM                    STORAGECLASS   AGE",
            "pvc-a1b2c3d4-e5f6-7890-abcd-ef1234567890   10Gi       RWO            Delete           Bound    default/postgres-data    standard       30d",
          ],
          "kubectl get events": [
            "LAST SEEN   TYPE      REASON              OBJECT                                MESSAGE",
            "2m          Warning   BackOff             pod/notification-svc-8f7e6d5c4-kl012  Back-off restarting failed container",
            "5m          Normal    Pulled              pod/api-gateway-7b9f4c6d8-xq2lm       Container image already present",
            "1h          Normal    ScalingReplicaSet   deployment/api-gateway                 Scaled up replica set to 2",
          ],
          "kubectl get ev": [], // alias for events
          "kubectl get statefulsets": [
            "NAME       READY   AGE",
            "postgres   1/1     30d",
          ],
          "kubectl get sts": [], // alias
          "kubectl get daemonsets": [
            "NAME         DESIRED   CURRENT   READY   UP-TO-DATE   AVAILABLE   NODE SELECTOR   AGE",
            "kube-proxy   3         3         3       3            3           <none>          90d",
          ],
          "kubectl get ds": [], // alias
          "kubectl get jobs": [
            "NAME                    COMPLETIONS   DURATION   AGE",
            "db-migration-v2         1/1           45s        2d",
          ],
          "kubectl get cronjobs": [
            "NAME             SCHEDULE    SUSPEND   ACTIVE   LAST SCHEDULE   AGE",
            "backup-daily     0 2 * * *   False     0        8h              30d",
          ],
          "kubectl get cj": [], // alias
          "kubectl get all": [
            "NAME                                  READY   STATUS             RESTARTS   AGE",
            "pod/api-gateway-7b9f4c6d8-xq2lm      1/1     Running            0          3d",
            "pod/api-gateway-7b9f4c6d8-kp7mn      1/1     Running            0          3d",
            "pod/user-service-5d4f7b8c9-abc12     1/1     Running            1          7d",
            "pod/notification-svc-8f7e6d5c4-kl012 0/1     CrashLoopBackOff   47         1d",
            "",
            "NAME               TYPE        CLUSTER-IP      EXTERNAL-IP   PORT(S)    AGE",
            "service/kubernetes ClusterIP   10.96.0.1       <none>        443/TCP    90d",
            "service/api-gateway ClusterIP  10.96.45.12     <none>        8080/TCP   3d",
            "",
            "NAME                               READY   UP-TO-DATE   AVAILABLE   AGE",
            "deployment.apps/api-gateway        2/2     2            2           3d",
            "deployment.apps/user-service       1/1     1            1           7d",
            "deployment.apps/notification-svc   0/1     1            0           1d",
          ],
          "kubectl cluster-info": [
            "\x1b[1;32mKubernetes control plane\x1b[0m is running at \x1b[1;33mhttps://10.96.0.1:6443\x1b[0m",
            "\x1b[1;32mCoreDNS\x1b[0m is running at \x1b[1;33mhttps://10.96.0.1:6443/api/v1/namespaces/kube-system/services/kube-dns:dns/proxy\x1b[0m",
          ],
          "kubectl config current-context": ["kubeglass-demo"],
          "kubectl config get-contexts": [
            "CURRENT   NAME              CLUSTER           AUTHINFO          NAMESPACE",
            "*         kubeglass-demo    kubeglass-demo    kubeglass-admin   default",
          ],
          "kubectl top nodes": [
            "NAME     CPU(cores)   CPU%   MEMORY(bytes)   MEMORY%",
            "node-1   245m         12%    3200Mi          41%",
            "node-2   189m         9%     2800Mi          36%",
            "node-3   312m         15%    4100Mi          53%",
          ],
          "kubectl top pods": [
            "NAME                              CPU(cores)   MEMORY(bytes)",
            "api-gateway-7b9f4c6d8-xq2lm      45m          128Mi",
            "api-gateway-7b9f4c6d8-kp7mn      38m          125Mi",
            "user-service-5d4f7b8c9-abc12     22m          256Mi",
            "notification-svc-8f7e6d5c4-kl012 1m           32Mi",
          ],
          "kubectl api-resources | head -20": [
            "NAME                              SHORTNAMES   APIVERSION                             NAMESPACED   KIND",
            "bindings                                        v1                                     true         Binding",
            "configmaps                        cm            v1                                     true         ConfigMap",
            "endpoints                         ep            v1                                     true         Endpoints",
            "events                            ev            v1                                     true         Event",
            "namespaces                        ns            v1                                     false        Namespace",
            "nodes                             no            v1                                     false        Node",
            "persistentvolumeclaims            pvc           v1                                     true         PersistentVolumeClaim",
            "persistentvolumes                 pv            v1                                     false        PersistentVolume",
            "pods                              po            v1                                     true         Pod",
            "secrets                                         v1                                     true         Secret",
            "serviceaccounts                   sa            v1                                     true         ServiceAccount",
            "services                          svc           v1                                     true         Service",
          ],
          "kubectl describe pod notification-svc": [
            "Name:           notification-svc-8f7e6d5c4-kl012",
            "Namespace:      default",
            "Status:         Running",
            "IP:             10.244.2.23",
            "Containers:",
            "  notification-svc:",
            "    Image:          notification-svc:1.0.3",
            "    State:          Waiting",
            "      Reason:       CrashLoopBackOff",
            "    Last State:     Terminated",
            "      Reason:       Error",
            "      Exit Code:    1",
            "    Restart Count:  47",
            "Events:",
            "  Type     Reason   Age  Message",
            "  Warning  BackOff  2m   Back-off restarting failed container",
          ],
          "kubectl logs notification-svc": [
            "2026-03-09T08:00:01Z ERROR failed to connect to message broker: dial tcp 10.96.30.5:5672: connection refused",
            "2026-03-09T08:00:01Z FATAL shutting down: required dependency unavailable",
          ],
          "helm list": [
            "NAME            NAMESPACE       REVISION        UPDATED                                 STATUS          CHART                   APP VERSION",
            "api-gateway     default         3               2026-03-01 10:23:45.123456 +0000 UTC    deployed        api-gateway-1.2.0       2.1.0",
            "monitoring      monitoring      1               2026-01-15 08:00:00.000000 +0000 UTC    deployed        kube-prometheus-45.0.0  0.68.0",
          ],
          "helm list -A": [
            "NAME            NAMESPACE       REVISION        UPDATED                                 STATUS          CHART                   APP VERSION",
            "api-gateway     default         3               2026-03-01 10:23:45.123456 +0000 UTC    deployed        api-gateway-1.2.0       2.1.0",
            "monitoring      monitoring      1               2026-01-15 08:00:00.000000 +0000 UTC    deployed        kube-prometheus-45.0.0  0.68.0",
            "ingress-nginx   ingress-nginx   2               2026-12-15 14:00:00.000000 +0000 UTC    deployed        ingress-nginx-4.9.0     1.9.5",
          ],
          "helm version": ["version.BuildInfo{Version:\"v3.14.0\", GitCommit:\"3fc9f4b\", GitTreeState:\"clean\", GoVersion:\"go1.21.5\"}"],
          "helm repo list": [
            "NAME            URL",
            "stable          https://charts.helm.sh/stable",
            "bitnami         https://charts.bitnami.com/bitnami",
            "prometheus      https://prometheus-community.github.io/helm-charts",
          ],
          "helm status api-gateway": [
            "NAME: api-gateway",
            "LAST DEPLOYED: Sat Mar  1 10:23:45 2026",
            "NAMESPACE: default",
            "STATUS: deployed",
            "REVISION: 3",
          ],
          "docker ps": [
            "CONTAINER ID   IMAGE                    COMMAND                  CREATED       STATUS       PORTS     NAMES",
            "a1b2c3d4e5f6   api-gateway:2.1.0        \"/docker-entrypoint.\u2026\"   3 days ago    Up 3 days              k8s_api-gateway",
            "f6e5d4c3b2a1   user-service:1.4.2       \"node server.js\"         7 days ago    Up 7 days              k8s_user-service",
          ],
          "docker images": [
            "REPOSITORY         TAG       IMAGE ID       CREATED        SIZE",
            "api-gateway        2.1.0     sha256:abc12   3 days ago     42MB",
            "user-service       1.4.2     sha256:def34   7 days ago     156MB",
            "postgres           15.4      sha256:567ab   30 days ago    378MB",
          ],
          "docker version": [
            "Client: Docker Engine - Community",
            " Version:           24.0.7",
            "",
            "Server: Docker Engine - Community",
            " Version:           24.0.7",
          ],
          "crictl ps": [
            "CONTAINER          IMAGE              CREATED            STATE     NAME                 POD ID",
            "a1b2c3d4e5f6       api-gateway:2.1.0  3 days ago         Running   api-gateway          abc123def456",
            "f6e5d4c3b2a1       user-svc:1.4.2     7 days ago         Running   user-service         def456abc789",
          ],
          "aws --version": ["aws-cli/2.15.0 Python/3.11.6 Linux/5.15.0-91-generic exe/x86_64.ubuntu.22"],
          "aws sts get-caller-identity": ["\x1b[31mUnable to locate credentials. You can configure credentials by running \"aws configure\".\x1b[0m"],
          "aws s3 ls": ["\x1b[31mUnable to locate credentials. You can configure credentials by running \"aws configure\".\x1b[0m"],
          "gcloud version": [
            "Google Cloud SDK 458.0.0",
            "bq 2.0.101",
            "core 2024.01.15",
            "gcloud-crc32c 1.0.0",
            "gsutil 5.27",
          ],
          "gcloud auth list": ["No credentialed accounts.", "", "To login, run:", "  $ gcloud auth login"],
          "az version": [
            "{",
            '  "azure-cli": "2.56.0",',
            '  "azure-cli-core": "2.56.0",',
            '  "azure-cli-telemetry": "1.1.0"',
            "}",
          ],
          "az account show": ["\x1b[31mPlease run 'az login' to setup account.\x1b[0m"],
          "oc version": [
            "Client Version: 4.14.8",
            "Kustomize Version: v5.0.1",
            "\x1b[33mUnable to connect to the server: dial tcp: lookup api.example.com: no such host\x1b[0m",
          ],
          "oc status": ["\x1b[33merror: you must be logged in to the server (Unauthorized)\x1b[0m"],
          "oc whoami": ["\x1b[33merror: you must be logged in to the server (Unauthorized)\x1b[0m"],
          "terraform version": ["Terraform v1.7.0", "on linux_amd64"],
          "terraform init": ["\x1b[31mError: No configuration files\x1b[0m"],
          "istioctl version": [
            "client version: 1.20.2",
            "\x1b[33munable to retrieve mesh version: Post \"https://10.96.0.1:443/api/v1/namespaces/istio-system/...\": dial tcp: connection refused\x1b[0m",
          ],
          "argocd version": [
            "argocd: v2.9.5+unknown",
            "  BuildDate:    2024-01-10T19:37:02Z",
            "  GitTreeState: clean",
          ],
          "flux version": [
            "flux: v2.2.2",
            "distribution: flux-v2.2.2",
          ],
          "cat": ["\x1b[31mcat: missing operand\x1b[0m"],
          "touch test.txt": [],
          "mkdir test": [],
          "rm": ["\x1b[31mrm: missing operand\x1b[0m"],
          "cp": ["\x1b[31mcp: missing file operand\x1b[0m"],
          "mv": ["\x1b[31mmv: missing file operand\x1b[0m"],
          "grep --version": ["grep (GNU grep) 3.8"],
          "awk --version | head -1": ["GNU Awk 5.1.0, API: 3.0 (GNU MPFR 4.1.0, GNU MP 6.2.1)"],
          "sed --version | head -1": ["sed (GNU sed) 4.9"],
          "find --version | head -1": ["find (GNU findutils) 4.9.0"],
          "tar --version | head -1": ["tar (GNU tar) 1.34"],
          "zip --version | head -3": ["Copyright (c) 1990-2008 Info-ZIP - Type 'zip \"-L\"' for software license."],
          "git --version": ["git version 2.39.2"],
          "git status": ["fatal: not a git repository (or any parent directory): .git"],
          "python3 --version": ["Python 3.10.12"],
          "python --version": ["Python 3.10.12"],
          "node --version": ["v20.11.0"],
          "npm --version": ["10.2.4"],
          "go version": ["go version go1.21.6 linux/amd64"],
          "java -version": [
            'openjdk version "17.0.9" 2023-10-17',
            'OpenJDK Runtime Environment (build 17.0.9+9-Ubuntu-122.04)',
          ],
          "ruby --version": ["ruby 3.0.2p107 (2021-07-07 revision 0db68f0233) [x86_64-linux-gnu]"],
          "gcc --version | head -1": ["gcc (Ubuntu 11.4.0-1ubuntu1~22.04) 11.4.0"],
          "make --version | head -1": ["GNU Make 4.3"],
          "systemctl status kubelet": [
            "\x1b[32m●\x1b[0m kubelet.service - kubelet: The Kubernetes Node Agent",
            "     Loaded: loaded (/lib/systemd/system/kubelet.service; enabled; vendor preset: enabled)",
            "     Active: \x1b[32mactive (running)\x1b[0m since Mon 2026-01-27 00:47:12 UTC; 42 days ago",
            "   Main PID: 156 (kubelet)",
          ],
          "journalctl -u kubelet --no-pager | tail -5": [
            "Mar 09 07:55:01 node-1 kubelet[156]: I0309 07:55:01.123456  Heartbeat ok",
            "Mar 09 07:56:01 node-1 kubelet[156]: I0309 07:56:01.234567  Heartbeat ok",
            "Mar 09 07:57:01 node-1 kubelet[156]: I0309 07:57:01.345678  Heartbeat ok",
          ],
          "kubectl": [
            "kubectl controls the Kubernetes cluster manager.",
            "",
            "Usage:",
            "  kubectl [command] [flags]",
            "",
            "\x1b[1mBasic Commands:\x1b[0m",
            "  get          Display one or many resources",
            "  describe     Show details of a specific resource",
            "  logs         Print the logs for a container in a pod",
            "  exec         Execute a command in a container",
            "  apply        Apply a configuration to a resource",
            "  delete       Delete resources",
            "  top          Display resource (CPU/memory) usage",
            "",
            "\x1b[1mCluster Management:\x1b[0m",
            "  cluster-info Display cluster information",
            "  version      Print client and server version",
            "  config       Modify kubeconfig files",
            "  api-resources Print the supported API resources",
            "",
            "Use \"kubectl <command> --help\" for more information about a given command.",
          ],
          "helm": [
            "The Kubernetes package manager",
            "",
            "Usage:",
            "  helm [command]",
            "",
            "\x1b[1mAvailable Commands:\x1b[0m",
            "  install     Install a chart",
            "  list        List releases",
            "  upgrade     Upgrade a release",
            "  rollback    Roll back a release",
            "  status      Show the status of a release",
            "  repo        Manage chart repositories",
            "  version     Print version information",
          ],
          "docker": [
            "Usage:  docker [OPTIONS] COMMAND",
            "",
            "\x1b[1mManagement Commands:\x1b[0m",
            "  container   Manage containers",
            "  image       Manage images",
            "  network     Manage networks",
            "  volume      Manage volumes",
            "",
            "\x1b[1mCommands:\x1b[0m",
            "  ps          List containers",
            "  images      List images",
            "  build       Build an image from a Dockerfile",
            "  run         Create and run a new container",
            "  pull        Download an image from a registry",
            "  version     Show Docker version information",
          ],
          "oc": [
            "OpenShift Client",
            "",
            "Usage:",
            "  oc [command]",
            "",
            "\x1b[1mBasic Commands:\x1b[0m",
            "  login       Log in to an OpenShift cluster",
            "  project     Switch to another project",
            "  status      Show an overview of the current project",
            "  get         Display one or many resources",
            "  version     Print client and server version",
          ],
          "aws": [
            "usage: aws [options] <command> <subcommand> [<subcommand> ...] [parameters]",
            "",
            "aws: error: the following arguments are required: command",
          ],
          "gcloud": [
            "Usage: gcloud [optional flags] <group | command>",
            "",
            "\x1b[1mCommonly used commands:\x1b[0m",
            "  gcloud auth login          Authorize gcloud to access the Cloud Platform",
            "  gcloud config set project  Set the active project",
            "  gcloud compute instances   Manage Compute Engine instances",
            "  gcloud container clusters  Manage GKE clusters",
            "  gcloud version             Print version information",
          ],
          "az": [
            "Usage: az [command] [subcommand]",
            "",
            "\x1b[1mSubgroups:\x1b[0m",
            "  aks        : Manage Azure Kubernetes Services",
            "  account    : Manage Azure subscription information",
            "  vm         : Manage Linux or Windows virtual machines",
            "  storage    : Manage Azure Cloud Storage resources",
          ],
          "terraform": [
            "Usage: terraform [global options] <subcommand> [args]",
            "",
            "\x1b[1mMain commands:\x1b[0m",
            "  init          Prepare your working directory",
            "  validate      Check whether the configuration is valid",
            "  plan          Show changes required by the current configuration",
            "  apply         Create or update infrastructure",
            "  destroy       Destroy previously-created infrastructure",
          ],
          "curl": [
            "curl: try 'curl --help' for more information",
          ],
          "wget": [
            "wget: missing URL",
            "Usage: wget [OPTION]... [URL]...",
          ],
          "ping": [
            "ping: usage error: Destination address required",
          ],
          "ssh": [
            "usage: ssh [-46AaCfGgKkMNnqsTtVvXxYy] [-B bind_interface]",
            "           [-b bind_address] [-c cipher_spec] [-D [bind_address:]port]",
            "           [-e escape_char] [-F configfile] [-I pkcs11]",
            "           [-i identity_file] destination [command]",
          ],
          "git": [
            "usage: git [-v | --version] [-h | --help] [-C <path>] [-c <name>=<value>]",
            "",
            "\x1b[1mCommon commands:\x1b[0m",
            "   clone     Clone a repository into a new directory",
            "   init      Create an empty Git repository",
            "   add       Add file contents to the index",
            "   commit    Record changes to the repository",
            "   push      Update remote refs along with associated objects",
            "   pull      Fetch from and integrate with another repository",
            "   status    Show the working tree status",
            "   log       Show commit logs",
          ],
          "kubens": [
            "NAMESPACE",
            "default",
            "kube-system",
            "kube-public",
            "monitoring",
            "ingress-nginx",
          ],
          "kubectx": [
            "kubeglass-demo",
          ],
          "stern": [
            "usage: stern <pod-query> [flags]",
            "",
            "Tail multiple pods and containers from Kubernetes.",
          ],
          "k9s": [
            "\x1b[33mK9s requires a terminal with a minimum size of 80x24.\x1b[0m",
            "\x1b[90mNote: K9s is a TUI application that cannot run inside this embedded terminal.\x1b[0m",
          ],
          "help": [
            "",
            "This is a simulated shell in \x1b[1;33mdemo mode\x1b[0m.",
            "",
            "\x1b[1mAvailable commands:\x1b[0m",
            "  \x1b[1;36mSystem:\x1b[0m      ls, pwd, whoami, hostname, date, uptime, id, uname, cat, echo",
            "               df -h, free -h, ps aux, top, ip addr, ifconfig, netstat, ss",
            "               env, curl, wget, grep, awk, sed, find, tar, git, make",
            "",
            "  \x1b[1;36mKubernetes:\x1b[0m  kubectl get [pods|nodes|deployments|services|namespaces|secrets|",
            "               configmaps|ingress|pvc|pv|events|statefulsets|daemonsets|jobs|",
            "               cronjobs|all] [-A] [-o wide]",
            "               kubectl describe, kubectl logs, kubectl top, kubectl cluster-info",
            "               kubectl config current-context, kubectl api-resources",
            "",
            "  \x1b[1;36mHelm:\x1b[0m        helm list [-A], helm version, helm repo list, helm status",
            "  \x1b[1;36mDocker:\x1b[0m      docker ps, docker images, docker version, crictl ps",
            "  \x1b[1;36mCloud CLIs:\x1b[0m   aws, gcloud, az, oc, terraform, istioctl, argocd, flux",
            "  \x1b[1;36mLanguages:\x1b[0m   python3, node, go, java, ruby, gcc",
            "",
            "  \x1b[1;90mTip:\x1b[0m Use \x1b[1m↑\x1b[0m/\x1b[1m↓\x1b[0m arrows to navigate command history.",
            "",
          ],
          "clear": [],
          "exit": [],
        };

        // Alias resolution: commands with empty arrays redirect to a canonical form.
        const COMMAND_ALIASES: Record<string, string> = {
          "ls -l": "ls -la",
          "ls -al": "ls -la",
          "ls -lah": "ls -la",
          "ll": "ls -la",
          "kubectl get svc": "kubectl get services",
          "kubectl get ns": "kubectl get namespaces",
          "kubectl get cm": "kubectl get configmaps",
          "kubectl get ing": "kubectl get ingress",
          "kubectl get ev": "kubectl get events",
          "kubectl get sts": "kubectl get statefulsets",
          "kubectl get ds": "kubectl get daemonsets",
          "kubectl get cj": "kubectl get cronjobs",
          "ps aux | head": "ps aux | head",
        };

        /** Resolve a command, trying exact match -> alias -> prefix fallback. */
        function resolveCommand(cmd: string): string[] | null {
          // 1. Exact match
          const exact = DEMO_COMMANDS[cmd];
          if (exact && exact.length > 0) return exact;

          // 2. Alias
          const alias = COMMAND_ALIASES[cmd];
          if (alias) {
            const aliased = DEMO_COMMANDS[alias];
            if (aliased && aliased.length > 0) return aliased;
          }

          // 3. Namespace-qualified kubectl: strip -n <ns> and try the base command
          const nsMatch = cmd.match(/^(kubectl\s+(?:get|describe|logs|top)\s+\S+)\s+(?:-n|--namespace)\s+\S+(.*)$/);
          if (nsMatch) {
            const base = `${nsMatch[1] ?? ''}${nsMatch[2] ?? ''}`.trim();
            return resolveCommand(base);
          }

          // 4. Prefix fallback: "ls /tmp" -> "ls", "kubectl get svc web" -> "kubectl get svc"
          const parts = cmd.split(/\s+/);
          while (parts.length > 1) {
            parts.pop();
            const shorter = parts.join(' ');
            const found = DEMO_COMMANDS[shorter];
            if (found && found.length > 0) return found;
            const aliasedShorter = COMMAND_ALIASES[shorter];
            if (aliasedShorter) {
              const af = DEMO_COMMANDS[aliasedShorter];
              if (af && af.length > 0) return af;
            }
          }

          return null;
        }

        // kubectl get answers from the objects of the session's demo cluster,
        // which stays its cluster when the app switches to another. These are
        // the modules the demo API already loaded.
        let demoGet: DemoGet | undefined;
        void Promise.all([import("@/lib/demo-data"), import("@/lib/demo-data/connect")]).then(([data, connect]) => {
          demoGet = (path) => {
            const cluster = useTerminalStore.getState().sessions.find((s) => s.id === sessionId)?.clusterContext;
            return cluster ? connect.asDemoContext(cluster, () => data.getDemoResponse(path)) : data.getDemoResponse(path);
          };
        });

        isDemoRef.current = true;
        demoExitedRef.current = false;
        demoLineRef.current = '';
        let demoHistoryIdx = -1;
        let demoSavedLine = '';

        /** Erase the current line visually and reset the buffer. */
        function clearDemoLine() {
          const len = demoLineRef.current.length;
          if (len > 0) {
            // Move cursor back, overwrite with spaces, move back again
            term.write(`\x1b[${len}D${' '.repeat(len)}\x1b[${len}D`);
          }
          demoLineRef.current = '';
          lineBufferRef.current = '';
        }

        /** Fully exit the demo shell - disable input and clean up state. */
        function exitDemoShell() {
          demoExitedRef.current = true;
          isDemoRef.current = false;
          demoLineRef.current = '';
          lineBufferRef.current = '';
          // Make the terminal read-only so keystrokes are visually ignored
          term.options.disableStdin = true;
          // Full demo exit: clear shell state, then force a clean reload.
          useTerminalStore.getState().clearAllSessions();
          exitDemoMode("/");
          onDisconnected?.();
        }

        term.onData((data) => {
          // After exit/Ctrl+D, reject all input
          if (demoExitedRef.current) return;

          if (data === "\r") {
            term.write("\r\n");
            const cmd = demoLineRef.current.trim();
            demoLineRef.current = '';
            lineBufferRef.current = '';
            demoHistoryIdx = -1;
            if (cmd) {
              const snap = useTerminalStore.getState();
              snap.addCommandToHistory(sessionId, cmd);
              snap.addRecentCommand(cmd);
            }
            if (cmd === "clear") {
              term.clear();
              term.write(prompt);
              return;
            }
            if (cmd === "exit") {
              term.writeln("\x1b[90m ■ Session ended.\x1b[0m");
              updateSession(sessionId, { connected: false, disconnected: true });
              exitDemoShell();
              return;
            }
            if (cmd) {
              const response = (demoGet && demoKubectl(cmd, namespace ?? "default", demoGet)) ?? resolveCommand(cmd);
              if (response) {
                response.forEach((line) => term.writeln(line));
              } else {
                term.writeln(`\x1b[31mbash: ${cmd.split(" ")[0]}: command not found\x1b[0m`);
              }
            }
            term.write(prompt);
          } else if (data === "\x7f") {
            if (demoLineRef.current.length > 0) {
              demoLineRef.current = demoLineRef.current.slice(0, -1);
              term.write("\b \b");
              lineBufferRef.current = demoLineRef.current;
            }
          } else if (data === "\t") {
            // The demo shell has no completion; a tab would only corrupt the line.
          } else if (data === "\x03") {
            demoLineRef.current = '';
            lineBufferRef.current = '';
            demoHistoryIdx = -1;
            term.write("^C\r\n");
            term.write(prompt);
          } else if (data === "\x04") {
            term.writeln("\r\n\x1b[90m ■ Session ended.\x1b[0m");
            updateSession(sessionId, { connected: false, disconnected: true });
            exitDemoShell();
          } else if (data === "\x1b[A") {
            const history = useTerminalStore.getState().commandHistory[sessionId] ?? [];
            if (history.length === 0) return;
            if (demoHistoryIdx === -1) {
              demoSavedLine = demoLineRef.current;
              demoHistoryIdx = history.length - 1;
            } else if (demoHistoryIdx > 0) {
              demoHistoryIdx--;
            } else {
              return; // Already at oldest
            }
            clearDemoLine();
            const histCmd = history[demoHistoryIdx] ?? '';
            demoLineRef.current = histCmd;
            lineBufferRef.current = histCmd;
            term.write(histCmd);
          } else if (data === "\x1b[B") {
            const history = useTerminalStore.getState().commandHistory[sessionId] ?? [];
            if (demoHistoryIdx === -1) return;
            demoHistoryIdx++;
            clearDemoLine();
            let line: string;
            if (demoHistoryIdx >= history.length) {
              demoHistoryIdx = -1;
              line = demoSavedLine;
            } else {
              line = history[demoHistoryIdx] ?? '';
            }
            demoLineRef.current = line;
            lineBufferRef.current = line;
            term.write(line);
          } else if (data === "\x01") {
            // Not fully implemented - just ignore to prevent garbage
          } else if (data === "\x05") {
            // Not fully implemented - just ignore to prevent garbage
          } else if (data === "\x0c") {
            term.clear();
            term.write(prompt + demoLineRef.current);
          } else if (data === "\x15") {
            clearDemoLine();
          } else if (data === "\x17") {
            const prev = demoLineRef.current;
            const trimmed = prev.replace(/\S+\s*$/, '');
            const removed = prev.length - trimmed.length;
            if (removed > 0) {
              term.write(`\x1b[${removed}D${' '.repeat(removed)}\x1b[${removed}D`);
              demoLineRef.current = trimmed;
              lineBufferRef.current = trimmed;
            }
          } else if (data.startsWith("\x1b")) {
            // Ignore escape sequences in the demo terminal.
          } else if (data >= " ") {
            demoLineRef.current += data;
            term.write(data);
            lineBufferRef.current = demoLineRef.current;
          }
        });
        return;
      }
      connectWebSocket(gen);
    });

    // Register for quick commands, broadcast relay, and command history.
    // Do NOT local-echo with term.write() - the server PTY echoes all
    // input back as output, so writing here would double-display.
    registerTerminalInput(sessionId, (data: string) => {
      sendToWs(data);
    });

    // Register clear callback
    registerTerminalClear(sessionId, () => {
      term.clear();
    });

    // Resize observer - throttled to avoid layout thrashing during drag resize
    let resizeRafId = 0;
    const resizeObserver = new ResizeObserver(() => {
      cancelAnimationFrame(resizeRafId);
      resizeRafId = requestAnimationFrame(() => {
        try {
          fitShown(fitAddon, containerRef.current);
        } catch (e) {
          // ignore fit errors during rapid resizes
          if (import.meta.env.DEV) console.warn('Terminal fit error during resize', e);
        }
      });
    });
    resizeObserver.observe(containerRef.current);

    return () => {
      closedByUserRef.current = true;
      runWhenReadyRef.current?.cancel();
      // The tab was closed (as opposed to the page going away): the server
      // ends the shell, a local one in tmux included.
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN && !useTerminalStore.getState().sessions.some((x) => x.id === sessionId)) {
        try { ws.send(JSON.stringify({ type: "terminal_close" })); } catch { /* closing anyway */ }
      }
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (pingTimerRef.current) clearInterval(pingTimerRef.current);
      if (bellTimerRef.current) clearTimeout(bellTimerRef.current);
      cancelAnimationFrame(resizeRafId);
      unregisterTerminalInput(sessionId);
      unregisterTerminalClear(sessionId);
      unregisterTerminalInstance(sessionId);
      resizeObserver.disconnect();
      // Close WebSocket before disposing terminal
      wsRef.current?.close();
      wsRef.current = null;
      // Dispose WebGL addon first (releases GPU context)
      webglAddonRef.current?.dispose();
      webglAddonRef.current = null;
      webLinksAddonRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;
      shellIntRef.current = null;
      shellMarks.dispose();
      capture.dispose();
      captureRef.current = null;
      commandStartTimeRef.current = null;
      statusColors.dispose();
      term.dispose();
      termRef.current = null;
    };
    // Terminal lifecycle is tied to sessionId only.
    // Theme and other visual props are updated dynamically via separate effects.
  }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Update terminal theme dynamically (no teardown)
  useEffect(() => {
    if (!termRef.current) return;
    const storeSnap = useTerminalStore.getState();
    const xt = resolveXtermTheme(
      theme,
      storeSnap.activeThemeId,
      storeSnap.customThemes,
    );
    termRef.current.options.theme = xt;
  }, [theme, activeThemeId]);

  // Update font size dynamically
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.fontSize = fontSize;
      fitShown(fitAddonRef.current, containerRef.current);
    }
  }, [fontSize]);

  // Update line height dynamically
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.lineHeight = lineHeight;
      fitShown(fitAddonRef.current, containerRef.current);
    }
  }, [lineHeight]);

  // Update cursor style dynamically
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.cursorStyle = cursorStyle;
      termRef.current.options.cursorBlink = cursorBlink;
    }
  }, [cursorStyle, cursorBlink]);

  // Update cosmetic terminal settings without reconnecting
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.scrollback = scrollbackLines;
    }
  }, [scrollbackLines]);

  // Option as the Meta key (Settings › Terminal), in open shells too.
  useEffect(() => {
    if (termRef.current) termRef.current.options.macOptionIsMeta = optionIsMeta;
  }, [optionIsMeta]);

  // Update copy-on-select dynamically
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (copyOnSelect) {
      const disposable = term.onSelectionChange(() => {
        const selection = term.getSelection();
        if (selection) {
          writeClipboard(selection).catch((e: unknown) => {
            if (import.meta.env.DEV) console.warn('Clipboard write failed', e);
          });
        }
      });
      return () => disposable.dispose();
    }
  }, [copyOnSelect]);

  // Expose search toggle
  const toggleSearch = useCallback(() => {
    setSearchVisible((v) => !v);
  }, []);

  // Store the search toggle on the store registry for external access
  useEffect(() => {
    registerTerminalSearchToggle(sessionId, toggleSearch);
    return () => {
      unregisterTerminalSearchToggle(sessionId);
    };
  }, [sessionId, toggleSearch, registerTerminalSearchToggle, unregisterTerminalSearchToggle]);

  // Reconnect handler for the "Connection lost" overlay
  const handleManualReconnect = useCallback(() => {
    // The user asked: the shell takes the keyboard once it is open.
    focusOnConnect.add(sessionId);
    overRef.current = false;
    setOver(false);
    reconnectAttemptRef.current = 0;
    closedByUserRef.current = false;
    seenRef.current = null;
    exitCodeRef.current = null;
    setEnded(null);
    setIsReconnecting(false);
    if (reconnectTimerRef.current) { clearTimeout(reconnectTimerRef.current); reconnectTimerRef.current = null; }
    termRef.current?.writeln("");
    connectWebSocket(mountGenRef.current);
  }, [connectWebSocket, sessionId]);
  useEffect(() => { reconnectRef.current = handleManualReconnect; }, [handleManualReconnect]);

  // The tab menus' Disconnect and Reconnect.
  useEffect(() => {
    terminalConnections[sessionId] = {
      disconnect: () => {
        closedByUserRef.current = true;
        if (reconnectTimerRef.current) { clearTimeout(reconnectTimerRef.current); reconnectTimerRef.current = null; }
        setIsReconnecting(false);
        wsRef.current?.close();
        updateSession(sessionId, { connected: false, disconnected: true });
        termRef.current?.writeln(`\r\n\x1b[90m ■ ${t("terminal.msg.disconnected")}\x1b[0m`);
        endSession();
      },
      reconnect: () => {
        // The old socket goes quietly, so its close doesn't start a second one.
        const old = wsRef.current;
        if (old) {
          old.onclose = null;
          old.onmessage = null;
          old.close();
        }
        handleManualReconnect();
      },
    };
    return () => { delete terminalConnections[sessionId]; };
  }, [sessionId, updateSession, handleManualReconnect, endSession]);

  // Stable callbacks for child components to prevent re-render cascades
  const handleScrollToLine = useCallback((line: number) => {
    termRef.current?.scrollToLine(line);
  }, []);

  const handleExportBlock = useCallback((block: { outputStart?: number; commandEnd?: number }) => {
    const term = termRef.current;
    if (!term || !block.outputStart || block.commandEnd == null) return;
    const buf = term.buffer.active;
    const lines: string[] = [];
    for (let i = block.outputStart; i < block.commandEnd; i++) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString());
    }
    writeClipboard(lines.join('\n')).catch(() => kubeToast.error(t("resourceList.copyFailed")));
  }, []);

  // Open the tab again once its container or shell has changed.
  useEffect(() => {
    if (!retryOnPropsRef.current) return;
    retryOnPropsRef.current = false;
    handleManualReconnect();
  }, [container, shell, handleManualReconnect]);

  /**
   * Open the tab again after no shell or a refusal: as it was, in another
   * container (a debug container), in the pod's default container
   * (container null, which the server picks), or with the shell the image has.
   */
  const retryWith = useCallback((change: { container?: string | null; anyShell?: boolean }) => {
    if (change.container === undefined && !change.anyShell) {
      handleManualReconnect();
      return;
    }
    retryOnPropsRef.current = true;
    setEnded(null);
    if (change.container !== undefined) {
      const next = change.container ?? undefined;
      updateSession(sessionId, { container: next, label: pod && next ? `${pod}/${next}` : (pod ?? next ?? "") });
    } else {
      updateSession(sessionId, { shellType: undefined, customCommand: undefined });
    }
  }, [sessionId, pod, updateSession, handleManualReconnect]);

  // A shell tab is on its own cluster (the socket's cluster=); so is what it offers instead.
  const tabCluster = useTabCluster(session);
  const isDisconnected = session?.disconnected && !session?.connected;
  const failedToConnect = (ended?.kind === "failed" || reconnectAttemptRef.current >= MAX_RECONNECT) && isDisconnected;

  return (
    <div
      className="relative w-full h-full overflow-hidden flex flex-col"
      style={{ backgroundColor: termBg }}
      role="region"
      aria-label={t("terminal.terminal")}
      aria-busy={isReconnecting || undefined}
    >
      {/* Bell flash overlay */}
      {bellFlash && (
        <div className="absolute inset-0 z-10 bg-white/10 pointer-events-none animate-pulse" />
      )}

      {/* Reconnecting overlay */}
      {isReconnecting && !failedToConnect && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/50 backdrop-blur-sm pointer-events-none">
          <div className="flex items-center gap-2.5 px-4 py-2.5 rounded-lg bg-surface-elevated/95 text-content-secondary text-xs border border-border shadow-dropdown">
            <svg className="w-4 h-4 animate-spin text-accent" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
            </svg>
            <span>{t("terminal.reconnecting")}</span>
          </div>
        </div>
      )}

      {/* Connection lost overlay - WS reconnect exhausted */}
      {failedToConnect && (
        <div className="absolute inset-x-0 bottom-0 z-20 flex items-center justify-center p-3">
          <button
            onClick={handleManualReconnect}
            className="flex items-center gap-2 px-3 py-1.5 rounded-md bg-accent/15 text-accent text-xs font-medium hover:bg-accent/25 transition-colors cursor-pointer"
            aria-label={t("terminal.reconnectToTerminalSession")}
          >
            <span>{ended?.kind === "failed" ? t("terminal.execFailedReconnect") : t("terminal.connectionLostClickTo")}</span>
          </button>
        </div>
      )}

      {/* The session ended: the way back, besides Enter */}
      {over && !failedToConnect && !ended && (
        <div className="absolute inset-x-0 bottom-0 z-20 flex items-center justify-center p-3">
          <button
            type="button"
            onClick={handleManualReconnect}
            className="flex items-center gap-2 px-3 py-1.5 rounded-md bg-accent/15 text-accent text-xs font-medium hover:bg-accent/25 transition-colors cursor-pointer"
            aria-label={t("terminal.reconnectToTerminalSession")}
          >
            <RotateCw className="size-3.5" aria-hidden="true" />
            <span>{t("terminal.reconnect")}</span>
          </button>
        </div>
      )}

      {/* Demo mode disconnected overlay */}
      {isDisconnected && demoExitedRef.current && (
        <div
          className="absolute inset-x-0 bottom-0 z-20 flex items-center justify-center p-3"
          role="status"
          aria-live="polite"
        >
          <span className="px-3 py-1.5 rounded-md bg-surface-elevated/90 text-content-tertiary text-xs border border-border">
            {t("terminal.sessionEndedCloseThis")}
          </span>
        </div>
      )}

      {/* The image has no shell: what else there is to do */}
      {ended?.kind === "noShell" && namespace && pod && (
        <NoShell namespace={namespace} pod={pod} container={ended.container ?? container} shell={ended.shell} onRetry={retryWith} cluster={tabCluster} />
      )}

      {/* The cluster refused the shell, or the sign-in ended: why, and what can help */}
      {ended?.kind === "refused" && namespace && pod && (
        <ShellRefused refusal={ended.refusal} namespace={namespace} pod={pod} container={container} onRetry={retryWith} cluster={tabCluster} />
      )}

      {/* Search overlay */}
      <TerminalSearch
        searchAddon={searchAddonRef.current}
        // The box goes with the focus in it: the terminal takes the keyboard back.
        onClose={() => { setSearchVisible(false); termRef.current?.focus(); }}
        visible={searchVisible}
      />

      {/* Command block gutter (left-side markers for shell integration) */}
      <CommandBlockGutter
        sessionId={sessionId}
        terminalHeight={containerRef.current?.clientHeight ?? 300}
        totalLines={(termRef.current?.buffer?.active?.length ?? 0)}
        viewportRows={termRef.current?.rows ?? 24}
        scrollOffset={scrollOffset}
        onScrollToLine={handleScrollToLine}
        onExportBlock={handleExportBlock}
      />

      {/* Terminal container. The outer div pads the text off the edge (the
          gutter's markers sit in the left padding). */}
      <div className="overflow-hidden flex-1 pt-1" style={{ width: "100%", paddingLeft: GUTTER_WIDTH }}>
        <div className="relative w-full h-full">
          <div
            ref={containerRef}
            className={`${className ?? ""} w-full h-full`}
            style={{ padding: 0, margin: 0 }}
            role="application"
            aria-label={t("terminal.terminalSession", { value: session?.customLabel || session?.label || sessionId })}
          />
        </div>
      </div>

    </div>
  );
}
