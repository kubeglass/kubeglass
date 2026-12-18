// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Compact badge that shows the current user's RBAC access scope,
 * derived from the capability profile. Displayed in the TopBar so
 * impersonation and demo mode remain visible at a glance.
 */
import { Crown, Eye, FlaskConical, Folder, FolderOpen, Lock, UserCheck } from "lucide-react";
import { memo } from "react";

import { useProfile } from "@/contexts/CapabilityProfileContext";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import type { AccessScope } from "@/types/capability-profile";
interface ScopeStyle {
  label: string;
  icon: typeof Crown;
  variant: "error" | "info" | "warning" | "accent" | "default";
  title: string;
}

const SCOPE_STYLES: Record<AccessScope, ScopeStyle> = {
  "cluster-admin": {
    get label() { return t("rbacScope.full.label"); },
    icon: Crown,
    variant: "error",
    get title() { return t("rbacScope.full.title"); },
  },
  "cluster-read": {
    get label() { return t("rbacScope.clusterRead.label"); },
    icon: Eye,
    variant: "info",
    get title() { return t("rbacScope.clusterRead.title"); },
  },
  "namespace-admin": {
    get label() { return t("rbacScope.namespaceWrite.label"); },
    icon: FolderOpen,
    variant: "warning",
    get title() { return t("rbacScope.namespaceWrite.title"); },
  },
  "namespace-read": {
    get label() { return t("rbacScope.namespaceRead.label"); },
    icon: Folder,
    variant: "accent",
    get title() { return t("rbacScope.namespaceRead.title"); },
  },
  minimal: {
    get label() { return t("rbacScope.limited.label"); },
    icon: Lock,
    variant: "default",
    get title() { return t("rbacScope.limited.title"); },
  },
};

const DEMO_STYLE: ScopeStyle = {
  get label() { return t("rbacScope.demo.label"); },
  icon: FlaskConical,
  variant: "accent",
  get title() { return t("rbacScope.demo.title"); },
};

const IMPERSONATION_STYLE: ScopeStyle = {
  get label() { return t("rbacScope.impersonating.label"); },
  icon: UserCheck,
  variant: "warning",
  get title() { return t("rbacScope.impersonating.title"); },
};

const BADGE_VARIANT_CLASS: Record<ScopeStyle["variant"], string> = {
  error: "kg-badge kg-badge-error",
  info: "kg-badge kg-badge-info",
  warning: "kg-badge kg-badge-warning",
  accent: "kg-badge kg-badge-accent",
  default: "kg-badge kg-badge-default",
};

export const RBACScopeBadge = memo(function RBACScopeBadge() {
  const { scope, loading } = useProfile();
  const impersonation = useAppStore((s) => s.impersonation);
  const demoActive = useAppStore((s) => s.demoActive);

  if (loading) return null;

  if (!impersonation && !demoActive) return null;

  const style = impersonation
    ? IMPERSONATION_STYLE
    : demoActive
      ? DEMO_STYLE
      : SCOPE_STYLES[scope];
  const Icon = style.icon;

  return (
    <span
      className={cn(
        BADGE_VARIANT_CLASS[style.variant],
        "rounded-md px-1.5 py-0.5 text-xs font-semibold leading-none select-none transition-colors",
      )}
      title={style.title}
      aria-label={style.title}
    >
      <Icon className="w-3 h-3" aria-hidden="true" />
      <span className="hidden sm:inline">{style.label}</span>
    </span>
  );
});
