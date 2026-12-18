// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Terminal type definitions for KubeGlass terminal system.
// Used across stores, components, and hooks.

import type { TerminalNotice } from "@/lib/terminal/exec-close";

/**
 * What a tab of the dock (the bottom panel) shows: a shell (a pod's
 * container, a node, this computer), a pod's or a workload's logs, or an
 * object's YAML to edit.
 */
export type TerminalType = 'pod-exec' | 'pod-logs' | 'workload-logs' | 'yaml-edit' | 'node-shell' | 'local-shell';

/** The object a workload-logs or yaml-edit tab is about. */
export interface DockObject {
  /** The kind, as the API names it: "Deployment". */
  readonly kind: string;
  /** Its resource, as in the API path: "deployments". */
  readonly plural: string;
  /** Its API group; "" for the core group. */
  readonly group: string;
  /** Absent for a cluster-scoped object. */
  readonly namespace?: string;
  readonly name: string;
}

/** Available shell types for pod exec sessions. */
export type ShellType = 'bash' | 'sh' | 'zsh' | 'ash' | 'custom';

/** Terminal cursor style options. */
export type CursorStyle = 'block' | 'bar' | 'underline';

/** Terminal bell style options. */
export type BellStyle = 'none' | 'visual' | 'sound';

/** Terminal layout modes. */
export type TerminalLayout = 'tabs' | 'split-h' | 'split-v' | 'grid';

/** A single terminal session. */
export interface TerminalSession {
  /** Unique session identifier (UUID). */
  readonly id: string;
  /** Display label (pod name or custom). */
  readonly label: string;
  /** User-defined custom label (from rename). */
  readonly customLabel?: string;
  /** Kubernetes namespace. */
  readonly namespace?: string;
  /** Pod name. */
  readonly pod?: string;
  /** Container name within the pod. */
  readonly container?: string;
  /** Which cluster context this terminal belongs to. */
  readonly clusterContext: string;
  /** Human-readable cluster display name. */
  readonly clusterDisplayName: string;
  /** Color assigned to this cluster for visual distinction. */
  readonly clusterColor: string;
  /** Shell type used for this session. */
  readonly shellType?: ShellType;
  /** Custom command for exec (overrides shell auto-detect). */
  readonly customCommand?: string;
  /** Type of terminal session. */
  readonly type: TerminalType;
  /** The object of a workload-logs or yaml-edit tab. */
  readonly object?: DockObject;
  /**
   * A shell of a pod's Shell tab: the page shows it, not the dock, and it
   * goes with the page (it isn't kept across reloads either).
   */
  readonly inline?: boolean;
  /** Timestamp when the session was created. */
  readonly createdAt: number;
  /** Font size for this specific session (overrides global). */
  readonly fontSize: number;
  /** Whether the session is currently recording. */
  readonly isRecording?: boolean;
  /** Whether this session is connected. */
  readonly connected?: boolean;
  /** Whether this session is disconnected but preserving scrollback. */
  readonly disconnected?: boolean;
  /** Whether this tab is pinned (prevents closing, sorted first). */
  readonly pinned?: boolean;
}

/** Quick command definition. */
export interface QuickCommand {
  /** Stable unique identifier for CRUD operations. Auto-generated if omitted. */
  readonly id?: string;
  /** Display label. */
  readonly label: string;
  /** Command string to send (include \n for execution). */
  readonly cmd: string;
  /** Optional description shown as tooltip. */
  readonly description?: string;
  /** Optional icon name. */
  readonly icon?: string;
  /** Whether this is a user-defined command. */
  readonly isCustom?: boolean;
}

/** Quick command group/category. */
export interface CommandGroup {
  /** Category title. */
  readonly title: string;
  /** Commands in this group. */
  readonly commands: QuickCommand[];
}

/** Terminal recording entry (asciicast format). */
export interface RecordingEntry {
  /** Timestamp offset from recording start (seconds). */
  readonly time: number;
  /**
   * Event type: 'o' for output, 'r' for a resize ("COLSxROWS"), as
   * asciicast v2 has them. What is typed isn't recorded, as asciinema rec
   * records it only with --stdin: a password at a prompt stays out of files.
   */
  readonly type: 'o' | 'r';
  /** The data string. */
  readonly data: string;
}

/** Terminal session recording. */
export interface TerminalRecording {
  /** Recording ID. */
  readonly id: string;
  /** Session ID this recording belongs to. */
  readonly sessionId: string;
  /** Recording start time. */
  readonly startedAt: number;
  /** Recording end time (undefined if still recording). */
  readonly endedAt?: number;
  /** Recorded events. */
  readonly entries: RecordingEntry[];
  /** Terminal dimensions at recording start. */
  readonly width: number;
  readonly height: number;
  /** It stopped by itself, at the most entries a recording keeps. */
  readonly full?: boolean;
}

/**
 * Terminal WebSocket message envelope - discriminated union on `type`. The
 * shell's output isn't one: it comes as binary messages of its bytes.
 *
 * Using a discriminated union allows type-safe payload access in `switch`
 * statements without manual type assertions:
 *
 * ```ts
 * switch (msg.type) {
 *   case 'terminal_resize': msg.payload; // TerminalResizePayload
 *   case 'terminal_meta':   msg.payload; // TerminalMetaPayload
 * }
 * ```
 */
type TerminalMessage =
  | TerminalMessageBase<'terminal_input', string>
  | TerminalMessageBase<'terminal_resize', TerminalResizePayload>
  | TerminalMessageBase<'terminal_ping', undefined>
  | TerminalMessageBase<'terminal_pong', undefined>
  | TerminalMessageBase<'terminal_idle_warning', TerminalNotice>
  | TerminalMessageBase<'terminal_closed', string | undefined>
  | TerminalMessageBase<'terminal_error', string>
  | TerminalMessageBase<'terminal_bell', undefined>
  | TerminalMessageBase<'terminal_title', string>
  | TerminalMessageBase<'terminal_record', string>
  | TerminalMessageBase<'terminal_meta', TerminalMetaPayload>
  | TerminalMessageBase<'error', string>;

/** WebSocket message types for terminal protocol, derived from the {@link TerminalMessage} union. */
type TerminalMessageType = TerminalMessage['type'];

/** Base shape for each variant of {@link TerminalMessage}. */
interface TerminalMessageBase<T extends TerminalMessageType, P> {
  readonly type: T;
  readonly sessionID?: string;
  readonly channel?: string;
  readonly payload?: P;
  readonly timestamp?: string;
}

/** Terminal resize payload. */
interface TerminalResizePayload {
  readonly cols: number;
  readonly rows: number;
}

/** Terminal meta payload (sent by backend after shell detection). */
interface TerminalMetaPayload {
  readonly shell: string;
  readonly pid?: number;
}

// Runtime helpers (getClusterDisplayName) live in @/lib/terminal/terminal-utils,
// and cluster colors in @/lib/cluster-colors, to keep this file declarative.

/** Recent connection entry for quick reconnect. */
export interface RecentConnection {
  readonly namespace: string;
  readonly pod: string;
  readonly container?: string;
  readonly clusterContext: string;
  readonly lastUsed: number;
}

/** Terminal profile - saved terminal layout configuration. */
export interface TerminalProfile {
  readonly id: string;
  readonly name: string;
  readonly layout: TerminalLayout;
  readonly sessions: Array<{
    readonly namespace?: string;
    readonly pod?: string;
    readonly container?: string;
    readonly clusterContext: string;
    readonly type: TerminalType;
    readonly shellType?: ShellType;
  }>;
  readonly createdAt: number;
}

/** A single command block detected via shell integration sequences. */
export interface CommandBlock {
  /** Unique block identifier. */
  readonly id: string;
  /** Buffer line number where the prompt starts. */
  readonly promptStart: number;
  /** Buffer line number where the command text starts. */
  readonly commandStart: number;
  /** Buffer line number where command output begins. */
  readonly outputStart: number;
  /** Buffer line number where command output ends. */
  readonly commandEnd?: number;
  /** The command string that was executed. */
  readonly command?: string;
  /** Exit code reported by the shell (via OSC 133;D). */
  readonly exitCode?: number;
  /** Wall-clock timestamp when the command started. */
  readonly startTime: number;
  /** Wall-clock timestamp when the command finished. */
  readonly endTime?: number;
}

/** Full 16-color ANSI palette plus UI chrome colors for a terminal theme. */
export interface TerminalThemeColors {
  readonly background: string;
  readonly foreground: string;
  readonly cursor: string;
  readonly cursorAccent: string;
  readonly selectionBackground: string;
  readonly black: string;
  readonly red: string;
  readonly green: string;
  readonly yellow: string;
  readonly blue: string;
  readonly magenta: string;
  readonly cyan: string;
  readonly white: string;
  readonly brightBlack: string;
  readonly brightRed: string;
  readonly brightGreen: string;
  readonly brightYellow: string;
  readonly brightBlue: string;
  readonly brightMagenta: string;
  readonly brightCyan: string;
  readonly brightWhite: string;
}

/** A user-defined or built-in terminal color theme. */
export interface CustomTerminalTheme {
  /** Unique theme identifier. */
  readonly id: string;
  /** Human-readable theme name. */
  readonly name: string;
  /** Full color palette. */
  readonly colors: TerminalThemeColors;
  /** Whether this theme ships with the application. */
  readonly builtIn?: boolean;
  /** Timestamp when the theme was created. */
  readonly createdAt: number;
}

