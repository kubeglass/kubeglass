// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * QuickCommandsBar - Shared quick commands toolbar with built-in and custom commands.
 *
 * Renders categorized command chips (System, Files, Process, Network,
 * K8s Debug) plus user-defined custom commands with add/remove support.
 * Used by both the global TerminalPanel and InlinePodTerminal.
 */
import { Check, Plus, Trash2, X } from "lucide-react";
import { useState } from "react";

import { t } from "@/i18n";
import { useTerminalStore } from "@/stores/terminalStore";
import type { CommandGroup } from "@/types/terminal";
/** Canonical set of quick commands shared across all terminal contexts. */
const quickCommandGroups: CommandGroup[] = [
  {
    get title() { return t("quickCommands.system"); },
    commands: [
      { /* i18n-ignore */ label: "whoami", cmd: "whoami\n", get description() { return t("quickCommands.currentUser"); } },
      { /* i18n-ignore */ label: "hostname", cmd: "hostname\n", get description() { return t("quickCommands.containerHostname"); } },
      { label: "uname -a", cmd: "uname -a\n", get description() { return t("quickCommands.systemInfo"); } },
      { /* i18n-ignore */ label: "uptime", cmd: "uptime\n", get description() { return t("quickCommands.systemUptime"); } },
      { label: "free -h", cmd: "free -h\n", get description() { return t("quickCommands.memoryUsage"); } },
      { label: "df -h", cmd: "df -h\n", get description() { return t("quickCommands.diskUsage"); } },
      { /* i18n-ignore */ label: "env", cmd: "env | sort\n", get description() { return t("quickCommands.environmentVars"); } },
      { /* i18n-ignore */ label: "id", cmd: "id\n", get description() { return t("quickCommands.userIdentity"); } },
    ],
  },
  {
    get title() { return t("quickCommands.files"); },
    commands: [
      { label: "ls -la", cmd: "ls -la\n", get description() { return t("quickCommands.listFiles"); } },
      { /* i18n-ignore */ label: "pwd", cmd: "pwd\n", get description() { return t("quickCommands.currentDirectory"); } },
      { /* i18n-ignore */ label: "find /", cmd: "find / -maxdepth 2 -type f 2>/dev/null | head -50\n", get description() { return t("quickCommands.findFiles"); } },
      { /* i18n-ignore */ label: "mount", cmd: "mount\n", get description() { return t("quickCommands.mountedVolumes"); } },
      { /* i18n-ignore */ label: "/etc/hosts", cmd: "cat /etc/hosts\n", get description() { return t("quickCommands.hostsFile"); } },
      { /* i18n-ignore */ label: "/etc/resolv.conf", cmd: "cat /etc/resolv.conf\n", get description() { return t("quickCommands.dnsConfig"); } },
    ],
  },
  {
    get title() { return t("quickCommands.process"); },
    commands: [
      { /* i18n-ignore */ label: "ps aux", cmd: "ps aux\n", get description() { return t("quickCommands.allProcesses"); } },
      { /* i18n-ignore */ label: "top", cmd: "top -b -n1 | head -20\n", get description() { return t("quickCommands.topProcesses"); } },
      { /* i18n-ignore */ label: "lsof", cmd: "lsof 2>/dev/null | head -30\n", get description() { return t("quickCommands.openFiles"); } },
    ],
  },
  {
    get title() { return t("quickCommands.network"); },
    commands: [
      { /* i18n-ignore */ label: "ip addr", cmd: "ifconfig 2>/dev/null || ip addr\n", get description() { return t("quickCommands.networkInterfaces"); } },
      { /* i18n-ignore */ label: "ip route", cmd: "ip route 2>/dev/null || route -n\n", get description() { return t("quickCommands.routingTable"); } },
      { label: "ss -tlnp", cmd: "ss -tlnp 2>/dev/null || netstat -tlnp\n", get description() { return t("quickCommands.listeningPorts"); } },
      { /* i18n-ignore */ label: "nslookup k8s", cmd: "nslookup kubernetes.default.svc.cluster.local 2>/dev/null || getent hosts kubernetes\n", get description() { return t("quickCommands.dnsLookup"); } },
      { /* i18n-ignore */ label: "curl health", cmd: "curl -sf http://localhost:8080/healthz 2>/dev/null || echo 'No endpoint'\n", get description() { return t("quickCommands.healthCheck"); } },
    ],
  },
  {
    get title() { return t("quickCommands.k8sDebug"); },
    commands: [
      { /* i18n-ignore */ label: "kube env", cmd: "printenv | grep -i kube\n", get description() { return t("quickCommands.k8sEnvVars"); } },
      { /* i18n-ignore */ label: "sa token", cmd: "cat /var/run/secrets/kubernetes.io/serviceaccount/token 2>/dev/null | head -c 50 && echo '...'\n", get description() { return t("quickCommands.saToken"); } },
      { /* i18n-ignore */ label: "sa certs", cmd: "ls -la /var/run/secrets/kubernetes.io/serviceaccount/ 2>/dev/null\n", get description() { return t("quickCommands.saCerts"); } },
      { /* i18n-ignore */ label: "os release", cmd: "cat /etc/os-release 2>/dev/null || cat /etc/redhat-release 2>/dev/null\n", get description() { return t("quickCommands.osInfo"); } },
    ],
  },
];

interface QuickCommandsBarProps {
  onSendCommand: (cmd: string) => void;
}

export function QuickCommandsBar({ onSendCommand }: QuickCommandsBarProps) {
  const [showAddCmd, setShowAddCmd] = useState(false);
  const [newCmdLabel, setNewCmdLabel] = useState("");
  const [newCmdValue, setNewCmdValue] = useState("");
  const userCommands = useTerminalStore((s) => s.userCommands);
  const addUserCommand = useTerminalStore((s) => s.addUserCommand);
  const removeUserCommand = useTerminalStore((s) => s.removeUserCommand);

  const saveCommand = () => {
    if (newCmdLabel.trim() && newCmdValue.trim()) {
      addUserCommand({
        label: newCmdLabel.trim(),
        cmd: newCmdValue.trim().endsWith("\n") ? newCmdValue.trim() : `${newCmdValue.trim()  }\n`,
        isCustom: true,
      });
      setNewCmdLabel("");
      setNewCmdValue("");
      setShowAddCmd(false);
    }
  };

  return (
    <div className="border-b border-border bg-surface-secondary px-2 py-1 overflow-x-auto shrink-0 animate-slide-down">
      <div className="flex items-center gap-3">
        {quickCommandGroups.map((group) => (
          <div key={group.title} className="flex items-center gap-1 shrink-0">
            <span className="text-xs font-semibold text-content-tertiary mr-0.5">
              {group.title}
            </span>
            {group.commands.map((cmd) => (
              <button
                key={cmd.label}
                onClick={() => onSendCommand(cmd.cmd)}
                className="inline-flex items-center h-5 px-1.5 rounded text-xs font-mono font-medium bg-surface border border-border text-content-secondary hover:bg-accent-muted hover:text-accent hover:border-accent/20 transition-all cursor-pointer whitespace-nowrap"
                title={cmd.description}
              >
                {cmd.label}
              </button>
            ))}
          </div>
        ))}

        {/* User-defined custom commands */}
        <div className="flex items-center gap-1 shrink-0 border-l border-border pl-3">
          <span className="text-xs font-semibold text-content-tertiary mr-0.5">
            {t("quickCommands.custom")}
          </span>
          {userCommands.map((cmd) => (
            <span key={cmd.label} className="inline-flex items-center gap-0.5 group shrink-0">
              <button
                onClick={() => onSendCommand(cmd.cmd)}
                className="inline-flex items-center h-5 px-1.5 rounded-l text-xs font-mono font-medium bg-surface border border-border text-content-secondary hover:bg-accent-muted hover:text-accent hover:border-accent/20 transition-all cursor-pointer whitespace-nowrap"
                title={cmd.description}
              >
                {cmd.label}
              </button>
              <button
                onClick={() => removeUserCommand(cmd.label)}
                className="inline-flex items-center h-5 px-0.5 rounded-r text-xs bg-surface border border-l-0 border-border text-content-tertiary hover:bg-status-error-muted hover:text-status-error hover:border-status-error/20 transition-all cursor-pointer opacity-0 group-hover:opacity-100"
                title={t("quickCommands.removeCommand")}
              >
                <Trash2 className="w-2.5 h-2.5" />
              </button>
            </span>
          ))}
          {showAddCmd ? (
            <span className="inline-flex items-center gap-1 shrink-0">
              <input
                type="text"
                value={newCmdLabel}
                onChange={(e) => setNewCmdLabel(e.target.value)}
                placeholder={t("common.name")}
                className="kg-input h-5 w-16 px-1 text-xs font-mono"
                // eslint-disable-next-line jsx-a11y/no-autofocus
                autoFocus
              />
              <input
                type="text"
                value={newCmdValue}
                onChange={(e) => setNewCmdValue(e.target.value)}
                placeholder={t("quickCommands.command")}
                className="kg-input h-5 w-28 px-1 text-xs font-mono"
                onKeyDown={(e) => {
                  if (e.key === "Enter") saveCommand();
                  else if (e.key === "Escape") {
                    // Only this: the maximized Shell tab keeps its size.
                    e.preventDefault();
                    setShowAddCmd(false);
                    setNewCmdLabel("");
                    setNewCmdValue("");
                  }
                }}
              />
              <button
                onClick={saveCommand}
                className="inline-flex items-center h-5 px-1 rounded text-xs bg-accent-muted text-accent hover:bg-accent/20 transition-all cursor-pointer"
                title={t("quickCommands.saveCommand")}
              >
                <Check className="w-3 h-3" />
              </button>
              <button
                onClick={() => { setShowAddCmd(false); setNewCmdLabel(""); setNewCmdValue(""); }}
                className="inline-flex items-center h-5 px-1 rounded text-xs text-content-tertiary hover:text-content transition-all cursor-pointer"
                aria-label={t("quickCommands.cancelAddingCommand")}
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ) : (
            <button
              onClick={() => setShowAddCmd(true)}
              className="inline-flex items-center h-5 px-1.5 rounded text-xs font-medium bg-surface border border-dashed border-border text-content-tertiary hover:bg-accent-muted hover:text-accent hover:border-accent/20 transition-all cursor-pointer whitespace-nowrap gap-0.5"
              title={t("quickCommands.addCustomCommand")}
            >
              <Plus className="w-3 h-3" /> {t("quickCommands.add")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
