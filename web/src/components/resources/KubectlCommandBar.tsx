// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Kubectl command bar: type a kubectl command with autocomplete and copy it to run yourself; it runs nothing. */
import {
  ArrowLeftRight,
  ArrowUpCircle,
  ChevronDown,
  ClipboardCheck,
  Copy,
  Download,
  Edit,
  Eye,
  FileCode,
  FileText,
  History,
  RefreshCw,
  RotateCcw,
  Scale,
  Search,
  Terminal,
  TerminalSquare,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { type FocusEvent, type KeyboardEvent, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { kubeToast } from "@/components/notifications/Toast";
import { Button } from "@/components/ui";
import { useOnChange } from "@/hooks/useOnChange";
import { t } from "@/i18n";
import { writeClipboard } from "@/lib/clipboard";
import {
  kubectlDelete,
  kubectlDescribe,
  kubectlEdit,
  kubectlExec,
  kubectlGet,
  kubectlGetYaml,
  type KubectlKind,
  kubectlLabel,
  kubectlLogs,
  kubectlPortForward,
  kubectlResource,
  kubectlRollout,
  kubectlScale,
  kubectlTop,
  onContext,
  shellEscape,
} from "@/lib/kubectl";
import { cn } from "@/lib/utils";
interface KubectlCommand {
  /** Display label */
  label: string;
  /** Full kubectl command string */
  command: string;
  /** Grouping category */
  group: "inspect" | "manage" | "debug" | "danger";
  /** Icon component */
  icon: React.ElementType;
  /** Optional description */
  description?: string;
  /** Keyboard shortcut hint */
  shortcut?: string;
}

interface KubectlCommandBarProps {
  /** The page's kind: pod, deployment, or "customresource" for every discovered kind. */
  kind: string;
  /** The kind as the registry knows it: a custom resource's commands name it by resource.group. */
  kindDef?: KubectlKind & { group: string };
  name: string;
  namespace?: string;
  /** The kubeconfig context the page shows, which every command names with --context. */
  context?: string;
  /** Compact mode shows only a small icon button */
  compact?: boolean;
  /** Cluster capabilities for dynamic command generation */
  capabilities?: {
    hasMetricsServer?: boolean;
    isOpenShift?: boolean;
    hasIstio?: boolean;
    hasVelero?: boolean;
  };
}

/** The popover's width where it has the room. */
const PANEL_WIDTH = 520;
/** The least room between the popover and the edge of what shows it. */
const EDGE = 8;

/**
 * The part of the window, left to right, where what el holds can be seen:
 * the window, less what el's scrolling or clipping ancestors (the page, a
 * pane) cut off, and less their scrollbars.
 */
function shownSpan(el: HTMLElement): { left: number; right: number } {
  let left = 0;
  let right = document.documentElement.clientWidth || window.innerWidth;
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    // An overflow-y of auto makes overflow-x compute to auto too, so a page that scrolls down clips sideways.
    if (getComputedStyle(p).overflowX === "visible") continue;
    const start = p.getBoundingClientRect().left + p.clientLeft;
    left = Math.max(left, start);
    right = Math.min(right, start + p.clientWidth);
  }
  return { left, right };
}

const GROUP_LABELS: Record<string, { label: string; color: string }> = {
  inspect: { get label() { return t("kubectlBar.inspect"); }, color: "text-accent" },
  manage: { get label() { return t("kubectlBar.manage"); }, color: "text-accent-teal" },
  debug: { get label() { return t("kubectlBar.debug"); }, color: "text-status-warning" },
  danger: { get label() { return t("kubectlBar.dangerZone"); }, color: "text-status-error" },
};

function buildCommands(
  kind: string,
  kindDef: KubectlCommandBarProps["kindDef"],
  name: string,
  namespace?: string,
  capabilities?: KubectlCommandBarProps["capabilities"],
  context?: string,
): KubectlCommand[] {
  const res = kubectlResource(kind, kindDef);
  // The kind-specific commands are a built-in kind's (and OpenShift's): a Knative Service is no core Service.
  const own = !kindDef || kindDef.builtin || kindDef.group.endsWith(".openshift.io");
  const k = own ? (kindDef?.kind ?? kind ?? "").toLowerCase() : "";
  const q = shellEscape;
  const nsArg = namespace ? ` -n ${q(namespace)}` : "";
  const cmds: KubectlCommand[] = [];

  // Inspect group
  cmds.push(
    { label: t("kubectlBar.getResource"), command: kubectlGet(res, name, namespace), group: "inspect", icon: Eye, description: t("kubectlBar.fetchResourceSummary"), shortcut: "G" },
    { label: t("kubectlBar.describe"), command: kubectlDescribe(res, name, namespace), group: "inspect", icon: FileText, description: t("kubectlBar.detailedResourceDescription") },
    { label: t("kubectlBar.getYaml"), command: kubectlGetYaml(res, name, namespace), group: "inspect", icon: FileCode, description: t("kubectlBar.fullResourceManifest") },
    { label: t("kubectlBar.getJson"), command: `${kubectlGet(res, name, namespace)} -o json`, group: "inspect", icon: FileCode, description: t("kubectlBar.resourceAsJson") },
    { label: t("kubectlBar.getWide"), command: `${kubectlGet(res, name, namespace)} -o wide`, group: "inspect", icon: Eye, description: t("kubectlBar.extendedOutputColumns") },
  );

  // Pod-specific debug commands
  if (k === "pod") {
    cmds.push(
      { label: t("kubectlBar.logs"), command: kubectlLogs(name, namespace), group: "debug", icon: FileText, description: t("kubectlBar.viewPodLogs") },
      { label: t("kubectlBar.logsFollow"), command: kubectlLogs(name, namespace, undefined, true), group: "debug", icon: FileText, description: t("kubectlBar.streamLogsInReal") },
      { label: t("kubectlBar.logsPrevious"), command: kubectlLogs(name, namespace, undefined, false, true), group: "debug", icon: History, description: t("kubectlBar.logsFromPreviousContainer") },
      { label: t("kubectlBar.execShell"), command: kubectlExec(name, namespace), group: "debug", icon: TerminalSquare, description: t("kubectlBar.openInteractiveShell") },
      { label: t("kubectlBar.portForward808080"), command: kubectlPortForward(name, namespace, 8080, 80), group: "debug", icon: ArrowLeftRight, description: t("kubectlBar.forwardLocalPortTo") },
    );
  }

  // Service-specific
  if (k === "service") {
    cmds.push(
      { label: t("kubectlBar.portForward808080"), command: kubectlPortForward(name, namespace, 8080, 80, true), group: "debug", icon: ArrowLeftRight, description: t("kubectlBar.forwardLocalPortTo2") },
      { label: t("kubectlBar.getEndpoints"), command: kubectlGet({ word: "endpoints", namespaced: true }, name, namespace), group: "inspect", icon: Eye, description: t("kubectlBar.viewServiceEndpoints") },
    );
  }

  // Scalable resources
  if (k === "deployment" || k === "statefulset" || k === "replicaset") {
    cmds.push(
      { label: t("kubectlBar.scaleTo1"), command: kubectlScale(res, name, 1, namespace), group: "manage", icon: ArrowUpCircle, description: t("kubectlBar.scaleTo1Replica") },
      { label: t("kubectlBar.scaleTo3"), command: kubectlScale(res, name, 3, namespace), group: "manage", icon: ArrowUpCircle, description: t("kubectlBar.scaleTo3Replicas") },
      { label: t("kubectlBar.scaleTo0Pause"), command: kubectlScale(res, name, 0, namespace), group: "manage", icon: Scale, description: t("kubectlBar.scaleDownToZero") },
    );
  }

  // Restartable resources
  if (k === "deployment" || k === "statefulset" || k === "daemonset") {
    cmds.push(
      { label: t("kubectlBar.rolloutRestart"), command: kubectlRollout("restart", res, name, namespace), group: "manage", icon: RotateCcw, description: t("kubectlBar.rollingRestartAllPods") },
      { label: t("kubectlBar.rolloutStatus"), command: kubectlRollout("status", res, name, namespace), group: "inspect", icon: RefreshCw, description: t("kubectlBar.checkRolloutProgress") },
      { label: t("kubectlBar.rolloutHistory"), command: kubectlRollout("history", res, name, namespace), group: "inspect", icon: History, description: t("kubectlBar.viewRevisionHistory") },
      { label: t("kubectlBar.rolloutUndo"), command: kubectlRollout("undo", res, name, namespace), group: "manage", icon: RotateCcw, description: t("kubectlBar.undoLastRollout") },
    );
  }

  // Metrics (if available)
  if (capabilities?.hasMetricsServer && (k === "pod" || k === "node")) {
    cmds.push(
      { label: t("kubectlBar.topMetrics"), command: kubectlTop(k, name, namespace), group: "inspect", icon: Zap, description: t("kubectlBar.realTimeCpuMemory") },
    );
  }

  // Common manage commands
  cmds.push(
    { label: t("common.edit"), command: kubectlEdit(res, name, namespace), group: "manage", icon: Edit, description: t("kubectlBar.openInDefaultEditor") },
    { label: t("kubectlBar.label"), command: kubectlLabel("label", res, name, namespace), group: "manage", icon: Edit, description: t("kubectlBar.addOrUpdateLabels") },
    { label: t("kubectlBar.annotate"), command: kubectlLabel("annotate", res, name, namespace), group: "manage", icon: Edit, description: t("kubectlBar.addOrUpdateAnnotations") },
  );

  // OpenShift-specific
  if (capabilities?.isOpenShift) {
    // oc rolls out only a DeploymentConfig this way; a Deployment rolls out on a change to its template.
    if (k === "deploymentconfig") {
      cmds.push(
        { label: /* i18n-ignore */ "oc rollout latest", command: `oc rollout latest ${res.word} ${q(name)}${nsArg}`, group: "manage", icon: RotateCcw, description: t("kubectlBar.triggerNewRolloutOpenshift") },
      );
    }
    if (k === "route") {
      cmds.push(
        { label: /* i18n-ignore */ "oc get route URL", command: `oc get route ${q(name)}${nsArg} -o jsonpath='{.spec.host}'`, group: "inspect", icon: Eye, description: t("kubectlBar.getRouteHostname") },
      );
    }
  }

  // Velero backup
  if (capabilities?.hasVelero && (k === "namespace" || k === "deployment")) {
    cmds.push(
      // A Namespace page's namespace is "": the namespace is the object itself.
      { label: t("kubectlBar.veleroBackup"), command: `velero backup create ${q(`${name}-backup`)} --include-namespaces ${q(namespace || name)}`, group: "manage", icon: Download, description: t("kubectlBar.createVeleroBackup") },
    );
  }

  // Danger zone
  cmds.push(
    { label: t("common.delete"), command: kubectlDelete(res, name, namespace), group: "danger", icon: Trash2, description: t("kubectlBar.permanentlyDeleteThisResource"), shortcut: "Del" },
    { label: t("kubectlBar.forceDelete"), command: `${kubectlDelete(res, name, namespace)} --force --grace-period=0`, group: "danger", icon: Trash2, description: t("kubectlBar.immediatelyTerminateNoGrace") },
  );

  return cmds.map((cmd) => ({ ...cmd, command: onContext(cmd.command, context) }));
}

export function KubectlCommandBar({
  kind,
  kindDef,
  name,
  namespace,
  context,
  compact = false,
  capabilities,
}: KubectlCommandBarProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [focusIdx, setFocusIdx] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [placed, setPlaced] = useState<{ left: number; width: number }>();
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listId = useId();
  const optionId = (i: number) => `${listId}-${i}`;

  const commands = useMemo(
    () => buildCommands(kind, kindDef, name, namespace, capabilities, context),
    [kind, kindDef, name, namespace, capabilities, context],
  );

  const filtered = useMemo(() => {
    if (!search) return commands;
    const lower = search.toLowerCase();
    return commands.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(lower) ||
        cmd.command.toLowerCase().includes(lower) ||
        cmd.description?.toLowerCase().includes(lower) ||
        cmd.group.toLowerCase().includes(lower),
    );
  }, [commands, search]);

  // Group filtered commands
  const grouped = useMemo(() => {
    const groups: Record<string, KubectlCommand[]> = {};
    for (const cmd of filtered) {
      if (!groups[cmd.group]) groups[cmd.group] = [];
      groups[cmd.group]?.push(cmd);
    }
    return groups;
  }, [filtered]);

  // Flat list for keyboard nav
  const flatList = useMemo(() => {
    const list: KubectlCommand[] = [];
    for (const group of ["inspect", "manage", "debug", "danger"]) {
      if (grouped[group]) list.push(...(grouped[group] ?? []));
    }
    return list;
  }, [grouped]);

  // Clear copy timer
  useEffect(() => {
    return () => { if (copyTimerRef.current) clearTimeout(copyTimerRef.current); };
  }, []);

  // Clear the search and focus it each time the bar opens.
  useOnChange(open, (isOpen) => {
    if (!isOpen) return;
    setSearch("");
    setFocusIdx(0);
  });
  useEffect(() => {
    if (open) requestAnimationFrame(() => searchRef.current?.focus());
  }, [open]);

  const handleCopy = useCallback(async (command: string, idx: number) => {
    try {
      await writeClipboard(command);
      setCopiedIdx(idx);
      kubeToast.success(t("common.copied"));
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => { setCopiedIdx(null); copyTimerRef.current = null; }, 1500);
    } catch {
      kubeToast.error(t("kubectlBar.failedToCopy"));
    }
  }, []);

  // The popover ends where its button ends, as at the end of a wide page's
  // header, moved left or right as far as it takes to stay in view, and
  // narrower where the page or pane has less room than PANEL_WIDTH: below
  // the name its button can be anywhere in the line, and the page clips
  // what runs past its edges. It stays in the page, after its button, so the focus goes
  // from one to the other in order and it scrolls with the page. It is
  // placed after each render while open (actions that load before its
  // button move it) and when the window resizes.
  useLayoutEffect(() => {
    if (!open) return;
    const wrapper = ref.current;
    if (!wrapper) return;
    const place = () => {
      const span = shownSpan(wrapper);
      const box = wrapper.getBoundingClientRect();
      const width = Math.max(0, Math.min(PANEL_WIDTH, span.right - span.left - 2 * EDGE));
      const x = Math.max(span.left + EDGE, Math.min(box.right - width, span.right - EDGE - width));
      const left = x - box.left;
      setPlaced((prev) => (prev?.left === left && prev.width === width ? prev : { left, width }));
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  });

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    function onClickOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, [open]);

  /** Closes the popover; from the keyboard, the focus goes back to its button. */
  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  // The popover's keys: the arrows go through the commands, from the search
  // box too, Enter copies one, and Esc closes and goes back to the button
  // (not on to the page, whose Esc leaves it). The commands are one Tab stop.
  const onPanelKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const inList = !!listRef.current?.contains(e.target as Node);
    const move = (to: number) => {
      e.preventDefault();
      const i = Math.max(0, Math.min(flatList.length - 1, to));
      setFocusIdx(i);
      if (inList) document.getElementById(optionId(i))?.focus();
    };
    switch (e.key) {
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        close();
        break;
      case "ArrowDown": move(focusIdx + 1); break;
      case "ArrowUp": move(focusIdx - 1); break;
      case "Home": if (inList) move(0); break;
      case "End": if (inList) move(flatList.length - 1); break;
      case "Enter":
      case " ":
        // A space in the search box is part of the search.
        if ((e.key === " " && !inList) || !flatList[focusIdx]) break;
        e.preventDefault();
        void handleCopy(flatList[focusIdx].command, focusIdx);
        break;
    }
  };
  // The focus going elsewhere (Tab past the commands) closes it.
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (e.relatedTarget && !ref.current?.contains(e.relatedTarget)) setOpen(false);
  };

  let globalIdx = -1;

  return (
    <div className="relative" ref={ref} onBlur={open ? onBlur : undefined}>
      {compact ? (
        <Button
          ref={triggerRef}
          className="p-1.5"
          title={t("kubectlBar.commands")}
          aria-label={t("kubectlBar.commands")}
          aria-expanded={open}
          onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
        >
          <Terminal className="w-3.5 h-3.5" />
        </Button>
      ) : (
        <Button
          ref={triggerRef}
          size="xs"
          aria-expanded={open}
          onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
        >
          <Terminal className="w-3.5 h-3.5" />
          <span>kubectl</span>
          <ChevronDown className={cn("w-3 h-3 transition-transform", open && "rotate-180")} />
        </Button>
      )}

      {open && (
        // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the popover's keys, for its search box and commands
        <div
          className="kg-dropdown-surface absolute right-0 top-full mt-1 z-50 w-[min(520px,calc(100vw-1rem))] bg-surface-elevated border border-border rounded-xl shadow-dropdown overflow-hidden animate-fade-in"
          style={placed && { left: placed.left, right: "auto", width: placed.width }}
          role="dialog"
          aria-label={t("kubectlBar.commands")}
          onKeyDown={onPanelKey}
        >
          {/* Search */}
          <div className="px-3 py-2.5 border-b border-border">
            <div className="flex items-center gap-2 bg-surface-inset rounded-lg px-2.5 py-1.5">
              <Search className="w-3.5 h-3.5 text-content-tertiary shrink-0" />
              <input
                ref={searchRef}
                type="text"
                role="combobox"
                aria-expanded
                aria-controls={listId}
                aria-autocomplete="list"
                aria-activedescendant={flatList[focusIdx] ? optionId(focusIdx) : undefined}
                aria-label={t("kubectlBar.searchCommands")}
                value={search}
                onChange={(e) => { setSearch(e.target.value); setFocusIdx(0); }}
                placeholder={t("kubectlBar.searchCommands")}
                className="flex-1 bg-transparent text-sm text-content placeholder:text-content-tertiary outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
                autoComplete="off"
                spellCheck={false}
              />
              {search && (
                <button onClick={() => setSearch("")} className="text-content-tertiary hover:text-content" aria-label={t("common.clearSearch")}>
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
            <div className="flex items-center gap-1.5 mt-1.5">
              <span className="text-xs text-content-tertiary">
                {t("kubectlBar.commandCount", { count: filtered.length })}
              </span>
              <span className="text-xs text-content-tertiary/50" aria-hidden="true">·</span>
              <span className="text-xs text-content-tertiary">
                <kbd className="font-mono">↑↓</kbd> {t("kubectlBar.navigate")} <kbd className="font-mono">{/* i18n-ignore */}Enter</kbd> {t("kubectlBar.copy")}
              </span>
            </div>
          </div>

          {/* Commands */}
          <div ref={listRef} id={listId} role="listbox" aria-label={t("kubectlBar.commands")} className="max-h-[min(420px,calc(100dvh-12rem))] overflow-y-auto scrollbar-thin">
            {["inspect", "manage", "debug", "danger"].map((groupKey) => {
              const cmds = grouped[groupKey];
              if (!cmds || cmds.length === 0) return null;
              const groupMeta = GROUP_LABELS[groupKey];
              if (!groupMeta) return null;
              return (
                <div key={groupKey} role="group" aria-labelledby={`${listId}-${groupKey}`}>
                  <div className="sticky top-0 z-10 bg-surface-elevated/95 backdrop-blur-sm px-3 py-1.5 border-b border-border/50">
                    <span id={`${listId}-${groupKey}`} className={cn("text-xs font-semibold", groupMeta.color)}>
                      {groupMeta.label}
                    </span>
                  </div>
                  {cmds.map((cmd) => {
                    globalIdx++;
                    const myIdx = globalIdx;
                    const focused = focusIdx === myIdx;
                    const Icon = cmd.icon;
                    const isDanger = cmd.group === "danger";
                    return (
                      // eslint-disable-next-line jsx-a11y/click-events-have-key-events -- the popover's keys (arrows, Enter) act on the commands
                      <div
                        key={`${cmd.group}-${cmd.label}`}
                        id={optionId(myIdx)}
                        role="option"
                        aria-selected={focused}
                        // One Tab stop: the highlighted command; the arrows move among them.
                        tabIndex={focused ? 0 : -1}
                        className={cn(
                          "flex items-center gap-2.5 px-3 py-2 transition-colors group cursor-pointer",
                          focused
                            ? isDanger
                              ? "bg-status-error-muted"
                              : "bg-accent-muted"
                            : "hover:bg-surface-inset",
                        )}
                        onClick={() => void handleCopy(cmd.command, myIdx)}
                        onMouseEnter={() => setFocusIdx(myIdx)}
                        onFocus={() => setFocusIdx(myIdx)}
                      >
                        <Icon className={cn(
                          "w-4 h-4 shrink-0",
                          isDanger ? "text-status-error" : focused ? "text-accent" : "text-content-tertiary"
                        )} />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className={cn(
                              "text-[0.8125rem] font-medium",
                              isDanger ? "text-status-error" : "text-content"
                            )}>
                              {cmd.label}
                            </span>
                            {cmd.shortcut && (
                              <kbd className="text-xs text-content-tertiary font-mono px-1 py-0.5 rounded border border-border">
                                {cmd.shortcut}
                              </kbd>
                            )}
                          </div>
                          <code className="text-xs font-mono text-content-tertiary truncate block mt-0.5">
                            {cmd.command}
                          </code>
                          {cmd.description && (
                            <span className="text-xs text-content-tertiary block mt-0.5">
                              {cmd.description}
                            </span>
                          )}
                        </div>
                        {/* The whole row copies; the icon says so, and that it did. */}
                        <span
                          aria-hidden
                          className={cn(
                            "shrink-0 p-1 rounded transition-all",
                            copiedIdx === myIdx
                              ? "text-status-success"
                              : focused ? "text-content-secondary" : "text-content-tertiary opacity-0 group-hover:opacity-100",
                          )}
                        >
                          {copiedIdx === myIdx ? (
                            <ClipboardCheck className="w-3.5 h-3.5" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
              );
            })}
            {filtered.length === 0 && (
              <div className="px-4 py-8 text-center text-sm text-content-tertiary">
                {t("kubectlBar.noCommandsMatching", { search })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
