// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Conditionally renders or disables children based on Kubernetes RBAC permissions. */

import { Info, ShieldOff } from "lucide-react";
import { Children, cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";

import { Tooltip } from "@/components/ui";
import { usePermissions } from "@/hooks/security/usePermissions";
import { t, Trans } from "@/i18n";
import { cn } from "@/lib/utils";
import type { KubeAction } from "@/types";
import { kubeActionLabel } from "@/types/permissions";
interface PermissionGateProps {
  /** The KubeAction to check (e.g., "deployment:delete"). */
  action: KubeAction;
  /** Target namespace for the permission check. */
  namespace?: string;
  /** Specific resource name to check. */
  name?: string;
  /** The cluster to check on, when it isn't the one the app shows (a dock tab's own). */
  cluster?: string;
  /**
   * Behavior when permission is denied. "disable" (default) renders
   * children with `disabled` and a tooltip, "hide" removes children from the
   * DOM entirely, and "custom" passes the `allowed` prop to children for
   * custom handling.
   */
  fallback?: "disable" | "hide" | "custom";
  /** Additional class for the wrapper. */
  className?: string;
  /** Children to render - typically a button or interactive control. */
  children: ReactNode;
}

export function PermissionGate({
  action,
  namespace,
  name,
  cluster,
  fallback = "disable",
  className,
  children,
}: PermissionGateProps) {
  const { can, tooltip: getTooltip, result, loading } = usePermissions([action], { namespace, name, cluster });
  const allowed = can(action);
  const tooltipText = getTooltip(action);

  // While loading, render children normally (optimistic)
  if (loading) return <>{children}</>;

  // Permission granted - render children as-is
  if (allowed) return <>{children}</>;

  // In read-only mode nothing can change, so changes aren't offered at all;
  // the top bar says why.
  if (result(action)?.readOnly) return null;

  // Hide mode: remove from DOM
  if (fallback === "hide") return null;

  // Custom mode: pass `allowed` prop to children
  if (fallback === "custom") {
    return (
      <>
        {Children.map(children, (child) => {
          if (isValidElement(child)) {
            return cloneElement(child as ReactElement<{ allowed?: boolean }>, { allowed: false });
          }
          return child;
        })}
      </>
    );
  }

  // Disable mode (default): wrap children with disabled state + tooltip
  return (
    <Refused label={kubeActionLabel(action)} reason={tooltipText?.split("\n").slice(1).join("\n").trim()} className={className}>
      {children}
    </Refused>
  );
}

/**
 * A control the user may not use: disabled, with PermissionGate's tooltip
 * saying what they may not do (label, such as "delete pods") and why
 * (reason: where, and the binding that would allow it). For refusals one
 * check doesn't answer, such as a change to several namespaces.
 */
export function Refused({ label, reason, className, children }: { label: string; reason?: string; className?: string; children: ReactNode }) {
  return (
    <PermissionDeniedTooltip label={label} reason={reason} className={className}>
      {Children.map(children, (child) => {
        if (isValidElement(child)) {
          const el = child as ReactElement<{
            disabled?: boolean;
            className?: string;
            "aria-disabled"?: boolean;
            onClick?: unknown;
            onMouseDown?: unknown;
          }>;
          return cloneElement(el, {
            disabled: true,
            "aria-disabled": true,
            className: cn(el.props.className, "!opacity-50 !cursor-not-allowed"),
            // Prevent click events on disabled elements
            onClick: (e: React.MouseEvent) => { e.preventDefault(); e.stopPropagation(); },
            onMouseDown: (e: React.MouseEvent) => { e.preventDefault(); e.stopPropagation(); },
          });
        }
        return child;
      })}
    </PermissionDeniedTooltip>
  );
}

interface PermissionDeniedTooltipProps {
  label: string;
  reason: string | undefined;
  className?: string;
  children: ReactNode;
}

function PermissionDeniedTooltip({
  label,
  reason,
  className,
  children,
}: PermissionDeniedTooltipProps) {
  const content = (
    <div className="space-y-2 text-left font-sans">
      <div className="flex items-center gap-1.5 text-status-warning font-semibold text-xs">
        <ShieldOff className="w-3.5 h-3.5" />
        {t("permissionGate.permissionRequired")}
      </div>
      <div className="text-xs text-content font-medium">
        <Trans k="permissionGate.noPermissionFor" values={{ action: <span className="text-accent">{label}</span> }} />
      </div>
      {reason && (
        <div className="text-[0.6875rem] text-content-secondary leading-relaxed whitespace-pre-wrap">
          {reason}
        </div>
      )}
      <div className="flex items-start gap-1.5 text-[0.625rem] text-content-tertiary bg-surface-inset rounded-md px-2 py-1.5">
        <Info className="w-3 h-3 shrink-0 mt-0.5" />
        <span>{t("permissionGate.contactYourPlatformTeam")}</span>
      </div>
    </div>
  );

  // A disabled control gets no pointer events, so the wrapper takes them:
  // hovering it or tapping it shows why (a finger has no hover). The reason
  // is its accessible description, which a screen reader reads on any device.
  return (
    <Tooltip content={content} placement="top" maxWidth={340} tap>
      <span
        className={cn("inline-flex cursor-not-allowed [&>*]:pointer-events-none", className)}
        role="button"
        tabIndex={0}
        aria-disabled
        aria-label={t("permissionGate.permissionDenied", { label })}
      >
        {children}
      </span>
    </Tooltip>
  );
}

