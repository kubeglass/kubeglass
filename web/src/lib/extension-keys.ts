// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Keys of the extensions file: an action's key and the hotkeys. The server
 * writes them normalized (extensions.NormalizeKey: Ctrl, Alt, Shift and
 * Meta in that order, then the key, letters upper case, as Ctrl-Shift-K);
 * keyOf writes a key press the same way. BUILTIN_KEYS are the keys
 * KubeGlass has, which come first, so Settings can say which extension
 * keys they take; the shortcut list and the dock's tooltips are written
 * from them too.
 */
import {
  ArrowDown,
  ArrowUp,
  CornerDownLeft,
  FileText,
  HelpCircle,
  Menu,
  RotateCcw,
  Search,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type { ElementType } from "react";

import { t } from "@/i18n";
import type { Extensions } from "@/lib/extensions";
import { isFirefox, isMac } from "@/lib/utils";

/** The keys KeyboardEvent.code names for punctuation, as the file writes them. */
const CODE_PUNCTUATION: Record<string, string> = {
  Slash: "/", Period: ".", Comma: ",", Semicolon: ";", Quote: "'",
  BracketLeft: "[", BracketRight: "]", Backslash: "\\", Equal: "=", Backquote: "`",
};

const NAMED = new Set(["Enter", "Backspace", "Delete", "Escape", "Insert", "Home", "End", "PageUp", "PageDown", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

/** A key press as the file writes keys, or undefined for a modifier alone or a key no entry can have. */
export function keyOf(e: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">): string | undefined {
  let name: string | undefined;
  const code = e.code ?? "";
  if (/^Key[A-Z]$/.test(code)) name = code.slice(3);
  else if (/^Digit[0-9]$/.test(code)) name = code.slice(5);
  else if (/^F([1-9]|1[0-2])$/.test(code)) name = code;
  else if (CODE_PUNCTUATION[code]) name = CODE_PUNCTUATION[code];
  else if (e.key === " ") name = "Space";
  else if (NAMED.has(e.key)) name = e.key;
  else if (/^[a-zA-Z0-9]$/.test(e.key)) name = e.key.toUpperCase();
  if (!name) return undefined;
  const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta"].filter(Boolean);
  return [...mods, name].join("-");
}

/**
 * A key as the list's row menus write theirs ("t", "T" for Shift-T,
 * "Ctrl+t"), or undefined for keys they don't show that way.
 */
export function menuShortcut(key: string | undefined): string | undefined {
  if (!key) return undefined;
  const bare = /^[A-Z0-9]$/.exec(key);
  if (bare) return key.toLowerCase();
  const shift = /^Shift-([A-Z])$/.exec(key);
  if (shift) return shift[1];
  const ctrl = /^Ctrl-([A-Z])$/.exec(key);
  if (ctrl) return `Ctrl+${ctrl[1]!.toLowerCase()}`;
  return undefined;
}

const MAC_MODIFIERS: Record<string, string> = { Ctrl: "⌃", Alt: "⌥", Shift: "⇧", Meta: "⌘" };
const MOD_ORDER = ["Ctrl", "Alt", "Shift", "Meta"];
const MOD = /^(Ctrl|Alt|Shift|Meta|Mod)-(?=.)/;
const NAMES: Record<string, string> = { ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Escape: "Esc" };

/** A key's modifiers and its name: "Mod--" is Mod and "-". */
function parseKey(key: string): { mods: string[]; name: string } {
  const mods: string[] = [];
  let rest = key;
  for (let m = MOD.exec(rest); m; m = MOD.exec(rest)) {
    mods.push(m[1]!);
    rest = rest.slice(m[0].length);
  }
  return { mods, name: rest };
}

/** A key with "Mod-" as this platform's command key (⌘ on a Mac, Ctrl elsewhere), its modifiers in the file's order. */
export function platformKey(key: string, mac: boolean): string {
  const { mods, name } = parseKey(key);
  const real = new Set(mods.map((m) => (m === "Mod" ? (mac ? "Meta" : "Ctrl") : m)));
  return [...MOD_ORDER.filter((m) => real.has(m)), name].join("-");
}

/**
 * A key as people read it: ⇧1, ⌘K and ⌃D on a Mac, Shift+1, Ctrl+K and
 * Ctrl+D elsewhere, a letter alone in lower case ("n"), arrows as arrows.
 */
export function keyLabel(key: string, mac: boolean): string {
  const { mods, name } = parseKey(platformKey(key, mac));
  const shown = NAMES[name] ?? (mods.length === 0 && /^[A-Z]$/.test(name) ? name.toLowerCase() : name);
  return mac ? mods.map((m) => MAC_MODIFIERS[m] ?? m).join("") + shown : [...mods, shown].join("+");
}

/** A key as this computer writes it: keyLabel for this platform ("Mod-K" is ⌘K on a Mac, Ctrl+K elsewhere). */
export function keyHere(key: string): string {
  return keyLabel(key, isMac);
}

/** A key as aria-keyshortcuts names it: Control+Shift+F, Meta+D. */
export function ariaKey(key: string, mac: boolean): string {
  const { mods, name } = parseKey(platformKey(key, mac));
  return [...mods.map((m) => (m === "Ctrl" ? "Control" : m)), name === " " ? "Space" : name].join("+");
}

/** The platform keys are read for: a Mac or not, and Firefox, which keeps one more. */
export interface KeyEnv {
  mac: boolean;
  firefox: boolean;
}

export const keyEnv = (): KeyEnv => ({ mac: isMac, firefox: isFirefox });

// The chords browsers keep whatever a page does: Chromium's reserved
// commands (BrowserCommandController::IsReservedCommandOrKey: new and close
// tab and window, restore tab, select the next and previous tab, quit) with
// their keys on each platform, and Firefox's keys marked reserved
// (browser-sets.inc: new tab and window, close, private window, quit).
const RESERVED_OTHER = ["Ctrl-T", "Ctrl-N", "Ctrl-W", "Ctrl-F4", "Ctrl-Shift-T", "Ctrl-Shift-W", "Ctrl-Shift-N", "Ctrl-Shift-Q", "Ctrl-Tab", "Ctrl-Shift-Tab", "Ctrl-PageUp", "Ctrl-PageDown", "Alt-F4"];
const RESERVED_MAC = ["Meta-T", "Meta-N", "Meta-W", "Meta-Q", "Shift-Meta-T", "Shift-Meta-W", "Shift-Meta-N", "Shift-Meta-[", "Shift-Meta-]", "Alt-Meta-ArrowLeft", "Alt-Meta-ArrowRight", "Ctrl-Tab", "Ctrl-Shift-Tab", "Ctrl-PageUp", "Ctrl-PageDown"];
const RESERVED_FIREFOX_OTHER = ["Ctrl-Shift-P", "Ctrl-Q"];
const RESERVED_FIREFOX_MAC = ["Shift-Meta-P"];

/** Whether the browser keeps key on this platform, so a page never sees it. */
export function browserKeeps(key: string, env: KeyEnv): boolean {
  const k = platformKey(key, env.mac);
  const kept = env.mac ? RESERVED_MAC : RESERVED_OTHER;
  const firefox = env.mac ? RESERVED_FIREFOX_MAC : RESERVED_FIREFOX_OTHER;
  return kept.includes(k) || (env.firefox && firefox.includes(k));
}

/**
 * Where a built-in key works. Lists and pages decide which keys an action
 * gets; logs and terminal keys work only while those have the focus, so
 * Settings names them but they don't stop an action.
 */
export type KeyPlace = "everywhere" | "lists" | "pages" | "logs" | "map" | "clusters" | "terminal" | "browser";

/** The sections of the shortcut list (KeyboardShortcuts). */
export type KeySection = "general" | "lists" | "pages" | "logs" | "map" | "clusters" | "terminal";

/** What a dock key does, for the dock's tooltips (dockKeyHint). */
export type DockAction =
  | "togglePanel" | "newTab" | "closeTab" | "prevTab" | "nextTab" | "splitH" | "splitV" | "fullscreen"
  | "search" | "clear" | "fontUp" | "fontDown" | "fontReset" | "broadcast" | "quickCommands" | "zoomPane";

export interface BuiltinKey {
  /** As the extensions file writes keys; "Mod-" is ⌘ on a Mac and Ctrl elsewhere. */
  keys: readonly string[];
  place: KeyPlace;
  /** What it does, in the UI language. */
  label: () => string;
  /** Its section of the shortcut list; the browser's keys aren't listed. */
  section?: KeySection;
  icon?: ElementType;
  /** What the list shows in place of the keys, for keys typed as characters (":", not Shift-;) or in a range ("1-9"). */
  shown?: (key: (k: string) => string) => string[];
  /** Only on a Mac, or only off one. */
  only?: "mac" | "other";
  /** A kind's own action (Shift-K kills a pod, u rolls back a Deployment): listed here, but checked per kind, so it doesn't take the key on other lists and pages. */
  kindAction?: boolean;
  /** The dock's action, for its tooltips. */
  action?: DockAction;
}

const digits = (from: number, to = 9) => Array.from({ length: to - from + 1 }, (_, i) => String(i + from));

/**
 * KubeGlass's own keys, in the order KeyboardShortcuts lists them, and the
 * browser's. Keys a browser keeps on a platform are never listed there
 * (browserKeeps), and none of the app's keys is one of them.
 */
export const BUILTIN_KEYS: readonly BuiltinKey[] = [
  { keys: ["Mod-K"], place: "everywhere", section: "general", icon: Search, label: () => t("shortcuts.openCommandPalette") },
  { keys: ["Mod-Shift-P"], place: "everywhere", section: "general", label: () => t("shortcuts.openCommandPaletteAlt") },
  { keys: ["Shift-;"], shown: () => [":"], place: "everywhere", section: "general", label: () => t("shortcuts.quickResourceJumpLike") },
  { keys: ["Shift-."], shown: () => [">"], place: "everywhere", section: "general", label: () => t("shortcuts.paletteCommands") },
  { keys: ["/"], place: "everywhere", section: "general", label: () => t("shortcuts.focusFilterInput") },
  { keys: ["N"], place: "everywhere", section: "general", label: () => t("shortcuts.openNamespacePicker") },
  { keys: digits(1), shown: () => ["1-9"], place: "everywhere", section: "general", label: () => t("shortcuts.switchToTabN") },
  { keys: ["Mod-Shift-K"], place: "everywhere", section: "general", label: () => t("shortcuts.openFleetClusterSwitcher") },
  { keys: ["Mod-B"], place: "everywhere", section: "general", label: () => t("shortcuts.toggleSidebar") },
  { keys: ["Mod-Z"], place: "everywhere", section: "general", icon: RotateCcw, label: () => t("shortcuts.undoLastDestructiveAction") },
  { keys: ["Shift-/"], shown: () => ["?"], place: "everywhere", section: "general", icon: HelpCircle, label: () => t("shortcuts.toggleThisHelp") },

  { keys: ["J", "ArrowDown"], place: "lists", section: "lists", icon: ArrowDown, label: () => t("shortcuts.moveDown") },
  { keys: ["K", "ArrowUp"], place: "lists", section: "lists", icon: ArrowUp, label: () => t("shortcuts.moveUp") },
  { keys: ["G", "Home"], shown: (k) => ["gg", k("Home")], place: "lists", section: "lists", label: () => t("shortcuts.goToFirstRow") },
  { keys: ["Shift-G", "End"], place: "lists", section: "lists", label: () => t("shortcuts.goToLastRow") },
  { keys: ["Enter"], place: "lists", section: "lists", icon: CornerDownLeft, label: () => t("shortcuts.openResourceDetail") },
  { keys: ["ArrowRight", "ArrowLeft"], place: "lists", section: "lists", label: () => t("shortcuts.expandRow") },
  { keys: ["Space"], place: "lists", section: "lists", label: () => t("shortcuts.toggleSelectFocusedRow") },
  { keys: ["Shift-Space", "Ctrl-Space"], place: "lists", section: "lists", label: () => t("shortcuts.selectRange") },
  { keys: ["Shift-F10"], place: "lists", section: "lists", icon: Menu, label: () => t("shortcuts.rowMenu") },
  { keys: ["L"], place: "lists", section: "lists", icon: FileText, label: () => t("shortcuts.rowLogs") },
  { keys: ["P"], place: "lists", section: "lists", label: () => t("shortcuts.previousLogs") },
  { keys: ["Shift-L"], place: "lists", section: "lists", label: () => t("shortcuts.logsInDock") },
  { keys: ["S"], place: "lists", section: "lists", icon: Terminal, label: () => t("shortcuts.shellOrScale") },
  { keys: ["Y"], place: "lists", section: "lists", label: () => t("shortcuts.viewYamlForFocused") },
  { keys: ["E"], place: "lists", section: "lists", label: () => t("shortcuts.editYaml") },
  { keys: ["Shift-E"], place: "lists", section: "lists", label: () => t("shortcuts.yamlInDock") },
  { keys: ["D"], place: "lists", section: "lists", label: () => t("shortcuts.describe") },
  { keys: ["Shift-F"], place: "lists", section: "lists", label: () => t("shortcuts.portForwardAny") },
  { keys: ["Shift-J"], place: "lists", section: "lists", label: () => t("shortcuts.goToOwner") },
  { keys: ["X"], place: "lists", section: "lists", label: () => t("shortcuts.secretValues") },
  { keys: ["I"], kindAction: true, place: "lists", section: "lists", label: () => t("shortcuts.setImage") },
  { keys: ["U"], kindAction: true, place: "lists", section: "lists", icon: RotateCcw, label: () => t("shortcuts.rollBack") },
  { keys: ["T"], kindAction: true, place: "lists", section: "lists", label: () => t("shortcuts.triggerCronJob") },
  { keys: ["R"], place: "lists", section: "lists", label: () => t("shortcuts.restartFocusedResource") },
  { keys: ["C"], place: "lists", section: "lists", label: () => t("shortcuts.copyResourceNameTo") },
  { keys: ["Shift-K"], kindAction: true, place: "lists", section: "lists", icon: Trash2, label: () => t("shortcuts.killPod") },
  { keys: ["Ctrl-D"], place: "lists", section: "lists", icon: Trash2, label: () => t("shortcuts.deleteWithOptions") },
  { keys: ["Z"], place: "lists", section: "lists", label: () => t("shortcuts.problemsOnly") },
  { keys: ["W"], place: "lists", section: "lists", label: () => t("shortcuts.wideColumns") },
  { keys: ["Shift-N", "Shift-A", "Shift-S", "Shift-R", "Shift-C", "Shift-M"], place: "lists", section: "lists", label: () => t("shortcuts.sortByNumbersFirst") },
  { keys: ["0"], shown: () => ["0", "1-9"], place: "lists", section: "lists", label: () => t("shortcuts.namespaceFavorites") },
  { keys: ["U"], shown: (k) => [k("U"), k("Enter")], kindAction: true, place: "lists", section: "lists", label: () => t("shortcuts.useNamespace", { key: keyLabel("Mod-Enter", isMac) }) },
  { keys: ["Escape"], place: "lists", section: "lists", icon: X, label: () => t("shortcuts.listEscape") },

  // An object's page (components/detail/detailKeys).
  { keys: digits(1), shown: () => ["1-9"], place: "pages", section: "pages", label: () => t("shortcuts.detailTab") },
  { keys: ["L"], place: "pages", section: "pages", icon: FileText, label: () => t("shortcuts.detail.logs") },
  { keys: ["Shift-L"], place: "pages", section: "pages", label: () => t("shortcuts.detail.logsInDock") },
  { keys: ["S"], place: "pages", section: "pages", icon: Terminal, label: () => t("shortcuts.detail.shellOrScale") },
  { keys: ["Y"], place: "pages", section: "pages", label: () => t("shortcuts.detail.yaml") },
  { keys: ["D"], place: "pages", section: "pages", label: () => t("shortcuts.detail.describe") },
  { keys: ["E"], place: "pages", section: "pages", label: () => t("shortcuts.detail.edit") },
  { keys: ["Shift-E"], place: "pages", section: "pages", label: () => t("shortcuts.detail.yamlInDock") },
  { keys: ["Shift-F"], place: "pages", section: "pages", label: () => t("shortcuts.detail.portForward") },
  { keys: ["R"], place: "pages", section: "pages", label: () => t("shortcuts.detail.restart") },
  { keys: ["T"], place: "pages", section: "pages", label: () => t("shortcuts.triggerCronJob") },
  // Only a Deployment's page has it (its rollback action), so an extensions-file U works on the others.
  { keys: ["U"], kindAction: true, place: "pages", section: "pages", icon: RotateCcw, label: () => t("shortcuts.rollBack") },
  { keys: ["Ctrl-D"], place: "pages", section: "pages", icon: Trash2, label: () => t("shortcuts.detail.delete") },
  { keys: ["Z"], place: "pages", section: "pages", label: () => t("shortcuts.detail.warningEvents") },
  { keys: ["Escape", "Backspace"], place: "pages", section: "pages", icon: X, label: () => t("shortcuts.detail.up") },
  // The shell keeps Tab and Esc: this leaves it for the Shell tab's toolbar (InlinePodTerminal).
  { keys: ["Meta-ArrowUp"], only: "mac", place: "pages", section: "pages", label: () => t("shortcuts.detail.leaveShell") },
  { keys: ["Ctrl-Shift-ArrowUp"], only: "other", place: "pages", section: "pages", label: () => t("shortcuts.detail.leaveShell") },

  // The log viewer (LogViewer), while the focus is in it.
  { keys: ["/"], place: "logs", section: "logs", icon: Search, label: () => t("shortcuts.logs.filter") },
  { keys: ["N", "Enter"], place: "logs", section: "logs", label: () => t("shortcuts.logs.nextMatch") },
  { keys: ["Shift-N", "Shift-Enter"], place: "logs", section: "logs", label: () => t("shortcuts.logs.previousMatch") },
  { keys: ["S"], place: "logs", section: "logs", label: () => t("shortcuts.logs.follow") },
  { keys: ["Shift-G"], place: "logs", section: "logs", label: () => t("shortcuts.logs.newest") },
  { keys: ["G"], place: "logs", section: "logs", label: () => t("shortcuts.logs.oldest") },
  { keys: ["W"], place: "logs", section: "logs", label: () => t("shortcuts.logs.wrap") },
  { keys: ["T"], place: "logs", section: "logs", label: () => t("shortcuts.logs.times") },
  { keys: ["J"], place: "logs", section: "logs", label: () => t("shortcuts.logs.json") },
  { keys: ["F"], place: "logs", section: "logs", label: () => t("shortcuts.logs.fullScreen") },
  { keys: digits(1, 5), shown: () => ["1-5"], place: "logs", section: "logs", label: () => t("shortcuts.logs.timeRange") },
  { keys: ["0"], place: "logs", section: "logs", label: () => t("shortcuts.logs.lineCount") },
  { keys: ["P"], place: "logs", section: "logs", label: () => t("shortcuts.logs.previousRun") },
  { keys: ["C"], place: "logs", section: "logs", label: () => t("shortcuts.logs.copy") },
  { keys: ["Mod-S"], place: "logs", section: "logs", label: () => t("shortcuts.logs.download") },
  { keys: ["Escape"], place: "logs", section: "logs", icon: X, label: () => t("shortcuts.logs.escape") },

  // The map (MapView), with the focus on it.
  { keys: ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"], shown: (k) => [`${k("ArrowLeft")} ${k("ArrowRight")} ${k("ArrowUp")} ${k("ArrowDown")}`], place: "map", section: "map", label: () => t("shortcuts.map.pan") },
  { keys: ["=", "-"], shown: () => ["+", "-"], place: "map", section: "map", label: () => t("shortcuts.map.zoom") },
  { keys: ["0"], place: "map", section: "map", label: () => t("shortcuts.map.fit") },
  { keys: ["J"], place: "map", section: "map", label: () => t("shortcuts.map.next") },
  { keys: ["K"], place: "map", section: "map", label: () => t("shortcuts.map.previous") },
  { keys: ["]", "["], place: "map", section: "map", label: () => t("shortcuts.map.problems") },
  { keys: ["Enter", "Space"], place: "map", section: "map", label: () => t("shortcuts.map.open") },
  { keys: ["Escape"], place: "map", section: "map", icon: X, label: () => t("shortcuts.map.escape") },

  // The Clusters page (FleetPage).
  { keys: ["Enter"], place: "clusters", section: "clusters", label: () => t("shortcuts.switchCluster") },
  { keys: ["O", "Space"], place: "clusters", section: "clusters", label: () => t("shortcuts.toggleClusterRow") },
  { keys: ["P"], place: "clusters", section: "clusters", label: () => t("shortcuts.pinCluster") },

  // The dock: showing it and a new tab from anywhere (useGlobalKeyboard),
  // the rest with the focus in it (useTerminalShortcuts). On a Mac ⌘ is the panel's
  // key and Ctrl the shell's; elsewhere the browser keeps Ctrl+T and Ctrl+W.
  { keys: ["Meta-`", "Ctrl-Shift-`"], only: "mac", action: "togglePanel", place: "everywhere", section: "terminal", icon: Terminal, label: () => t("shortcuts.toggleTerminalPanel") },
  { keys: ["Ctrl-`"], only: "other", action: "togglePanel", place: "everywhere", section: "terminal", icon: Terminal, label: () => t("shortcuts.toggleTerminalPanel") },
  { keys: ["Ctrl-Shift-T"], only: "mac", action: "newTab", place: "everywhere", section: "terminal", label: () => t("shortcuts.newTerminal") },
  // VS Code's key for a new terminal.
  { keys: ["Ctrl-Shift-`"], only: "other", action: "newTab", place: "everywhere", section: "terminal", label: () => t("shortcuts.newTerminal") },
  { keys: ["Ctrl-Shift-W"], only: "mac", action: "closeTab", place: "terminal", section: "terminal", label: () => t("shortcuts.closeTab") },
  { keys: digits(1).map((d) => `Mod-${d}`), shown: (k) => [`${k("Mod-1")}-9`], place: "terminal", section: "terminal", label: () => t("shortcuts.dockTabN") },
  { keys: ["Ctrl-Shift-["], action: "prevTab", place: "terminal", section: "terminal", label: () => t("shortcuts.previousTab") },
  { keys: ["Ctrl-Shift-]"], action: "nextTab", place: "terminal", section: "terminal", label: () => t("shortcuts.nextTab") },
  { keys: ["Mod-D"], action: "splitH", place: "terminal", section: "terminal", label: () => t("shortcuts.splitHorizontal") },
  { keys: ["Mod-Shift-D"], action: "splitV", place: "terminal", section: "terminal", label: () => t("shortcuts.splitVertical") },
  { keys: ["Shift-Meta-F"], only: "mac", action: "fullscreen", place: "terminal", section: "terminal", label: () => t("shortcuts.terminalFullScreen") },
  { keys: ["Meta-F"], only: "mac", action: "search", place: "terminal", section: "terminal", icon: Search, label: () => t("shortcuts.searchInTerminal") },
  // Windows Terminal's and GNOME Terminal's key for find, which also works in a shell.
  { keys: ["Ctrl-Shift-F", "Ctrl-F"], only: "other", action: "search", place: "terminal", section: "terminal", icon: Search, label: () => t("shortcuts.searchInTerminal") },
  { keys: ["Mod-="], action: "fontUp", place: "terminal", section: "terminal", label: () => t("shortcuts.zoomIn") },
  { keys: ["Mod--"], action: "fontDown", place: "terminal", section: "terminal", label: () => t("shortcuts.zoomOut") },
  { keys: ["Mod-0"], action: "fontReset", place: "terminal", section: "terminal", label: () => t("shortcuts.resetZoom") },
  { keys: ["Meta-K"], only: "mac", action: "clear", place: "terminal", section: "terminal", label: () => t("shortcuts.clearTerminal") },
  { keys: ["Mod-Shift-B"], action: "broadcast", place: "terminal", section: "terminal", label: () => t("shortcuts.broadcastMode") },
  { keys: ["Mod-Shift-P"], action: "quickCommands", place: "terminal", section: "terminal", label: () => t("shortcuts.quickCommandsBar") },
  { keys: ["Alt-ArrowLeft", "Alt-ArrowRight", "Alt-ArrowUp", "Alt-ArrowDown"], shown: (k) => [`${k("Alt-ArrowLeft")} → ↑ ↓`], place: "terminal", section: "terminal", label: () => t("shortcuts.navigateBetweenPanes") },
  { keys: ["Mod-]"], place: "terminal", section: "terminal", label: () => t("shortcuts.cyclePanesForward") },
  { keys: ["Mod-["], place: "terminal", section: "terminal", label: () => t("shortcuts.cyclePanesBackward") },
  { keys: ["Mod-Shift-Enter"], action: "zoomPane", place: "terminal", section: "terminal", label: () => t("shortcuts.zoomUnzoomPane") },
  { keys: ["Ctrl-H", "Ctrl-J", "Ctrl-K", "Ctrl-L"], shown: (k) => [`${k("Ctrl-H")}/J/K/L`], place: "terminal", section: "terminal", label: () => t("shortcuts.vimStylePaneNavigation") },

  // Browsers keep these whatever a page does.
  { keys: [...new Set([...RESERVED_MAC, ...RESERVED_OTHER])], place: "browser", label: () => t("extensions.keys.browser") },
];

/** A built-in's keys on both platforms, as keyOf writes key presses. */
const fileKeys = new Map(BUILTIN_KEYS.map((b) => [b, new Set(b.keys.flatMap((k) => [platformKey(k, true), platformKey(k, false)]))]));

/** A built-in's keys on this platform, without the ones the browser keeps there. */
export function keysOn(b: BuiltinKey, env: KeyEnv): string[] {
  if (b.only && (b.only === "mac") !== env.mac) return [];
  return b.keys.map((k) => platformKey(k, env.mac)).filter((k) => !browserKeeps(k, env));
}

/** A line of the shortcut list: what a key does and the keys, as this platform writes them. */
export interface ShortcutRow {
  label: string;
  icon?: ElementType;
  keys: string[];
}

/** The shortcut list's lines of a section, for this platform: no ⌘ off a Mac, no key the browser keeps. */
export function shortcutRows(section: KeySection, env: KeyEnv): ShortcutRow[] {
  const show = (k: string) => keyLabel(k, env.mac);
  return BUILTIN_KEYS.flatMap((b) => {
    if (b.section !== section) return [];
    const keys = keysOn(b, env);
    if (keys.length === 0) return [];
    return [{ label: b.label(), icon: b.icon, keys: b.shown ? b.shown(show) : keys.map(show) }];
  });
}

/** The dock's key for an action on this platform, for a tooltip ("⌘D") and aria-keyshortcuts; undefined where it has none. */
export function dockKeyHint(action: DockAction, env: KeyEnv = keyEnv()): { label: string; aria: string } | undefined {
  for (const b of BUILTIN_KEYS) {
    if (b.action !== action) continue;
    const key = keysOn(b, env)[0];
    if (key) return { label: keyLabel(key, env.mac), aria: ariaKey(key, env.mac) };
  }
  return undefined;
}

/** A label with its key after it, for a title: "Split horizontally (⌘D)", or the label alone. */
export function withKeyHint(label: string, action: DockAction): string {
  const hint = dockKeyHint(action);
  return hint ? `${label} (${hint.label})` : label;
}

/**
 * The built-in key taken at places, if any, on either platform:
 * everywhere's and the browser's are taken wherever. A kind's own actions
 * aren't here; keyConflicts finds those per kind.
 */
export function builtinKey(key: string, places: readonly KeyPlace[]): BuiltinKey | undefined {
  return BUILTIN_KEYS.find((b) => !b.kindAction && fileKeys.get(b)!.has(key) && (b.place === "everywhere" || b.place === "browser" || places.includes(b.place)));
}

/** Every place a key of the file can meet one of KubeGlass's. */
const ALL_PLACES: readonly KeyPlace[] = ["lists", "pages", "logs", "clusters", "terminal"];

/** A kind action's key ("s", "K" for Shift-K) as the file writes keys. */
function fileKey(key: string): string {
  return /^[A-Z]$/.test(key) ? `Shift-${key}` : key.toUpperCase();
}

/** A kind as keyConflicts needs it: its id, and the actions of its lists with their keys. */
interface KindKeys {
  id: string;
  actions?: readonly { key?: string; label: () => string }[];
}

/** A key of the file that another key takes, or that the browser keeps. */
export interface KeyConflict {
  key: string;
  /** The entry with the key: an action's name, or "hotkey". */
  entry: string;
  /** What has the key first. */
  takenBy: string;
}

/**
 * The file's keys that won't always work: KubeGlass's own keys come first
 * (an action's key on lists, pages, logs and the terminal, and the keys of
 * its kinds' own actions; a hotkey everywhere it is taken), an action's key
 * comes before a hotkey on that kind's pages, and two actions on the same
 * kind share one key. resolve tells kinds written differently apart (Pod,
 * pods, po) and gives their own actions.
 */
export function keyConflicts(ext: Pick<Extensions, "actions" | "hotkeys"> | undefined, resolve?: (name: string) => KindKeys | undefined): KeyConflict[] {
  const out: KeyConflict[] = [];
  const actions = (ext?.actions ?? []).filter((a) => a.key);
  const ids = (kinds: readonly string[]) => kinds.map((k) => (k.trim() === "*" ? "*" : (resolve?.(k.trim())?.id ?? k.trim().toLowerCase())));
  const overlap = (a: readonly string[], b: readonly string[]) => {
    const x = ids(a);
    const y = ids(b);
    return x.includes("*") || y.includes("*") || x.some((k) => y.includes(k));
  };
  const kindAction = (kinds: readonly string[], key: string) => {
    for (const k of kinds) {
      const own = k.trim() === "*" ? undefined : resolve?.(k.trim())?.actions?.find((x) => x.key && fileKey(x.key) === key);
      if (own) return own;
    }
    return undefined;
  };
  for (const [i, a] of actions.entries()) {
    const builtin = builtinKey(a.key!, ALL_PLACES);
    if (builtin) {
      out.push({ key: a.key!, entry: a.name, takenBy: builtin.label() });
      continue;
    }
    const own = kindAction(a.kinds, a.key!);
    if (own) {
      out.push({ key: a.key!, entry: a.name, takenBy: own.label() });
      continue;
    }
    const earlier = actions.slice(0, i).find((b) => b.key === a.key && overlap(a.kinds, b.kinds));
    if (earlier) out.push({ key: a.key!, entry: a.name, takenBy: earlier.name });
  }
  for (const [key, h] of Object.entries(ext?.hotkeys ?? {})) {
    const entry = h.description || h.command;
    const builtin = builtinKey(key, ALL_PLACES);
    if (builtin) {
      out.push({ key, entry, takenBy: builtin.label() });
      continue;
    }
    const action = actions.find((a) => a.key === key);
    if (action) out.push({ key, entry, takenBy: action.name });
  }
  return out;
}
