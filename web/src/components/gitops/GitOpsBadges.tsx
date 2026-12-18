// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** GitOps status badges (sync, health). */
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Heart,
  Loader2,
  Pause,
  XCircle,
} from "lucide-react";
import { memo } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import type {
  GitOpsHealthStatus,
  GitOpsProviderKind,
  GitOpsSyncStatus,
} from "@/types/gitops-providers";
const syncStatusConfig: Record<
  GitOpsSyncStatus,
  { icon: React.ElementType; color: string; bg: string; label: string }
> = {
  Synced: {
    icon: CheckCircle2,
    color: "text-status-success",
    bg: "bg-status-success-muted",
    get label() { return t("gitopsBadges.synced"); },
  },
  OutOfSync: {
    icon: AlertTriangle,
    color: "text-status-warning",
    bg: "bg-status-warning-muted",
    get label() { return t("gitopsBadges.outOfSync"); },
  },
  Unknown: {
    icon: AlertCircle,
    color: "text-content-tertiary",
    bg: "bg-surface-secondary",
    get label() { return t("common.unknown"); },
  },
};

const healthStatusConfig: Record<
  GitOpsHealthStatus,
  { icon: React.ElementType; color: string; bg: string; label: string }
> = {
  Healthy: {
    icon: Heart,
    color: "text-status-success",
    bg: "bg-status-success-muted",
    get label() { return t("common.healthy"); },
  },
  Degraded: {
    icon: XCircle,
    color: "text-status-error",
    bg: "bg-status-error-muted",
    get label() { return t("common.degraded"); },
  },
  Progressing: {
    icon: Loader2,
    color: "text-accent",
    bg: "bg-accent-muted",
    get label() { return t("gitopsBadges.progressing"); },
  },
  Suspended: {
    icon: Pause,
    color: "text-content-tertiary",
    bg: "bg-surface-secondary",
    get label() { return t("gitopsBadges.suspended"); },
  },
  Missing: {
    icon: AlertCircle,
    color: "text-status-error",
    bg: "bg-status-error-muted",
    get label() { return t("gitopsBadges.missing"); },
  },
  Unknown: {
    icon: AlertCircle,
    color: "text-content-tertiary",
    bg: "bg-surface-secondary",
    get label() { return t("common.unknown"); },
  },
};

/** A sync status in words. */
export function syncStatusLabel(status: GitOpsSyncStatus): string {
  return (syncStatusConfig[status] ?? syncStatusConfig.Unknown).label;
}

/** A health status in words. */
export function healthStatusLabel(status: GitOpsHealthStatus): string {
  return (healthStatusConfig[status] ?? healthStatusConfig.Unknown).label;
}

/** Pill badge showing sync status (Synced / Out-of-Sync / Unknown). */
export const SyncBadge = memo(function SyncBadge({
  status,
  size = "md",
}: {
  status: GitOpsSyncStatus;
  size?: "sm" | "md";
}) {
  const cfg = syncStatusConfig[status] ?? syncStatusConfig.Unknown;
  const sizeClasses =
    size === "sm"
      ? "px-1.5 py-px text-[0.625rem] gap-0.5"
      : "px-2 py-0.5 text-xs gap-1";
  const iconSize = size === "sm" ? "h-2.5 w-2.5" : "h-3 w-3";
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full font-medium",
        sizeClasses,
        cfg.bg,
        cfg.color,
      )}
    >
      <cfg.icon className={iconSize} />
      {cfg.label}
    </span>
  );
});

/** Pill badge showing health status (Healthy / Degraded / Progressing / …). */
export const HealthBadge = memo(function HealthBadge({
  status,
  size = "md",
}: {
  status: GitOpsHealthStatus;
  size?: "sm" | "md";
}) {
  const cfg = healthStatusConfig[status] ?? healthStatusConfig.Unknown;
  const sizeClasses =
    size === "sm"
      ? "px-1.5 py-px text-[0.625rem] gap-0.5"
      : "px-2 py-0.5 text-xs gap-1";
  const iconSize = size === "sm" ? "h-2.5 w-2.5" : "h-3 w-3";
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full font-medium",
        sizeClasses,
        cfg.bg,
        cfg.color,
      )}
    >
      <cfg.icon
        className={cn(iconSize, status === "Progressing" && "animate-spin")}
      />
      {cfg.label}
    </span>
  );
});

/** Compact provider badge (Argo CD / Flux CD), optionally showing instance namespace. */
export const ProviderBadge = memo(function ProviderBadge({
  kind,
  size = "md",
  instanceId,
}: {
  kind: GitOpsProviderKind;
  size?: "sm" | "md";
  instanceId?: string;
}) {
  const label = kind === "argocd" ? "Argo CD" : "Flux CD";
  const color =
    kind === "argocd"
      ? "text-gitops-argocd bg-gitops-argocd/10"
      : "text-gitops-flux bg-gitops-flux/10";
  const sizeClasses =
    size === "sm" ? "px-1 py-px text-[0.625rem]" : "px-1.5 py-0.5 text-xs";

  // When an instanceId is provided and it differs from the default, show the namespace
  const instanceNs = instanceId?.split("/")[1];
  const showInstance = instanceNs && instanceNs !== "argocd" && instanceNs !== "flux-system";

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded font-medium",
        sizeClasses,
        color,
      )}
    >
      {label}
      {showInstance && (
        <span className="opacity-60">({instanceNs})</span>
      )}
    </span>
  );
});
