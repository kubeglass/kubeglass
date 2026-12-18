// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The terminal's More menus: the actions a toolbar doesn't show, in groups.
 * TerminalMoreMenu is the panel's (quick and colon commands, command
 * history, recording, the panel's height, a link to the settings);
 * TerminalMenu draws any such menu, and the Shell tab builds its own.
 */
import {
  Check,
  Circle,
  Clock,
  Command,
  Download,
  FileText,
  Radio,
  Settings,
  Square,
  Zap,
} from "lucide-react";

import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { t } from "@/i18n";
import { dockKeyHint } from "@/lib/extension-keys";
import { cn } from "@/lib/utils";
import { useTerminalStore } from "@/stores/terminalStore";

import { downloadRecording, recordingOf } from "./SessionRecorder";
import { panelHeightFor, panelSizeOf, TERMINAL_SIZES, terminalSizeLabel } from "./terminalSizes";

interface MenuAction {
  icon?: React.ElementType;
  label: string;
  shortcut?: string;
  active?: boolean;
  /** Set for one of a group of choices: the item is a radio, checked when true. */
  checked?: boolean;
  danger?: boolean;
  onClick: () => void;
}

export interface MenuGroup {
  label: string;
  items: MenuAction[];
  /** Draw the items side by side, for a short choice such as a shell. */
  row?: boolean;
}

interface TerminalMoreMenuProps {
  onQuickCmds: () => void;
  onColonCmds: () => void;
  onHistory: () => void;
  onRecording: () => void;
  /** Opens Settings › Terminal. */
  onSettings: () => void;
  onClose: () => void;
  showQuickCmds: boolean;
  showColonCmds: boolean;
  showHistory: boolean;
  activeSessionId: string | null;
}

export function TerminalMoreMenu({
  onQuickCmds,
  onColonCmds,
  onHistory,
  onRecording,
  onSettings,
  onClose,
  showQuickCmds,
  showColonCmds,
  showHistory,
  activeSessionId,
}: TerminalMoreMenuProps) {
  const sessions = useTerminalStore((s) => s.sessions);
  const panelHeight = useTerminalStore((s) => s.panelHeight);
  const setPanelHeight = useTerminalStore((s) => s.setPanelHeight);
  const isFullscreen = useTerminalStore((s) => s.isFullscreen);
  const setFullscreen = useTerminalStore((s) => s.setFullscreen);
  const broadcastMode = useTerminalStore((s) => s.broadcastMode);
  const setBroadcastMode = useTerminalStore((s) => s.setBroadcastMode);
  // On phones the panel is always full screen.
  const isMobile = useIsMobile();

  const session = activeSessionId
    ? sessions.find((s) => s.id === activeSessionId)
    : null;
  const isRecording = session?.isRecording ?? false;
  // The tab's recording once it has stopped, to save (:export does the same).
  const recordings = useTerminalStore((s) => s.recordings);
  const saved = session && !isRecording ? recordingOf(recordings, session.id) : undefined;

  const groups: MenuGroup[] = [
    {
      label: t("terminalMoreMenu.commands"),
      items: [
        {
          icon: Zap,
          label: t("terminalMoreMenu.quickCommands"),
          shortcut: dockKeyHint("quickCommands")?.label,
          active: showQuickCmds,
          onClick: () => { onQuickCmds(); onClose(); },
        },
        {
          icon: Command,
          label: t("terminalMoreMenu.colonCommands"),
          shortcut: ":",
          active: showColonCmds,
          onClick: () => { onColonCmds(); onClose(); },
        },
      ],
    },
    {
      label: t("terminalMoreMenu.history"),
      items: [
        {
          icon: Clock,
          label: t("terminalMoreMenu.commandHistory"),
          shortcut: "↑",
          active: showHistory,
          onClick: onHistory,
        },
      ],
    },
    {
      label: t("terminalMoreMenu.tools"),
      items: [
        {
          icon: isRecording ? Square : Circle,
          label: isRecording ? t("terminalMoreMenu.stopRecording") : t("terminalMoreMenu.startRecording"),
          danger: isRecording,
          onClick: () => { onRecording(); onClose(); },
        },
        ...(saved ? [
          { icon: Download, label: t("recorder.downloadCast"), onClick: () => { downloadRecording(saved, "cast"); onClose(); } },
          { icon: FileText, label: t("recorder.downloadText"), onClick: () => { downloadRecording(saved, "txt"); onClose(); } },
        ] : []),
        // Typing in one shell types in the others; the toolbar then picks which.
        {
          icon: Radio,
          label: broadcastMode ? t("broadcast.stop") : t("broadcast.start"),
          shortcut: dockKeyHint("broadcast")?.label,
          active: broadcastMode,
          onClick: () => { setBroadcastMode(!broadcastMode); onClose(); },
        },
      ],
    },
    // Another way to resize the panel than dragging its top edge (WCAG 2.5.7).
    ...(isMobile ? [] : [{
      label: t("terminalHeight.panel"),
      items: TERMINAL_SIZES.map((size): MenuAction => ({
        label: terminalSizeLabel(size),
        checked: !isFullscreen && panelSizeOf(panelHeight) === size,
        onClick: () => { setPanelHeight(panelHeightFor(size)); setFullscreen(false); onClose(); },
      })),
    }]),
    {
      label: t("terminalMoreMenu.preferences"),
      items: [
        {
          icon: Settings,
          label: t("terminalMoreMenu.terminalSettings"),
          onClick: () => { onSettings(); onClose(); },
        },
      ],
    },
  ];

  return <TerminalMenu label={t("terminalMoreMenu.terminalActions")} groups={groups} />;
}

/**
 * A menu of groups of actions, with a heading per group; choices among
 * several are radios. onSelect runs after any item, to close the menu.
 */
export function TerminalMenu({ label, groups, onSelect }: { label: string; groups: readonly MenuGroup[]; onSelect?: () => void }) {
  return (
    <div className="py-1" role="menu" aria-label={label}>
      {groups.map((group, gi) => (
        <div key={group.label} role="group" aria-label={group.label}>
          {gi > 0 && <div className="h-px bg-border mx-2 my-1" />}
          <div className="px-3 pt-1.5 pb-0.5 text-xs font-semibold text-content-tertiary select-none" aria-hidden="true">
            {group.label}
          </div>
          {group.row ? (
            <div className="flex flex-wrap gap-1 px-3 py-1">
              {group.items.map((item) => (
                <button
                  key={item.label}
                  onClick={() => { item.onClick(); onSelect?.(); }}
                  role={item.checked === undefined ? "menuitem" : "menuitemradio"}
                  aria-checked={item.checked}
                  className={cn(
                    "rounded-md border px-2 py-0.5 text-xs transition-colors",
                    item.checked ? "border-accent bg-accent-muted text-accent" : "border-border text-content-secondary hover:bg-surface-inset hover:text-content",
                  )}
                >
                  {item.label}
                </button>
              ))}
            </div>
          ) : group.items.map((item) => {
            const Icon = item.checked === undefined ? item.icon : item.checked ? Check : undefined;
            return (
              <button
                key={item.label}
                onClick={() => { item.onClick(); onSelect?.(); }}
                role={item.checked === undefined ? "menuitem" : "menuitemradio"}
                aria-checked={item.checked}
                className={cn(
                  "w-full flex items-center gap-2.5 px-3 py-1.5 text-xs transition-colors cursor-pointer",
                  item.active || item.checked
                    ? "bg-accent-muted/50 text-accent"
                    : item.danger
                      ? "text-status-error hover:bg-status-error/10"
                      : "text-content-secondary hover:bg-surface-inset hover:text-content",
                )}
              >
                {Icon ? (
                  <Icon
                    aria-hidden="true"
                    className={cn(
                      "w-3.5 h-3.5 shrink-0",
                      item.danger && "fill-current",
                    )}
                  />
                ) : (
                  <span className="w-3.5 h-3.5 shrink-0" />
                )}
                <span className="flex-1 text-left">{item.label}</span>
                {item.shortcut && (
                  <kbd className="text-xs text-content-tertiary font-mono">
                    {item.shortcut}
                  </kbd>
                )}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}
