// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The top of an object's page: its kind, name and state on one line with
 * what can be done to it, and where it lives under that. Every action shows
 * its key in its tooltip and says it in aria-keyshortcuts. None of them is
 * a primary button: when something is wrong, the fix in the problem banner
 * is the one to press.
 *
 * Below a medium width the actions that aren't pinned fold into a menu; in
 * compact mode (a phone on the Logs or Shell tab) the header is one line
 * and every action is in the menu.
 */
import type { LucideIcon } from "lucide-react";
import { Check, Copy, MoreHorizontal } from "lucide-react";
import { memo, type ReactNode } from "react";

import { PermissionGate, Refused } from "@/components/PermissionGate";
import { Button, Kbd, Tooltip } from "@/components/ui";
import { DropdownMenu, type MenuItem } from "@/components/ui/DropdownMenu";
import { usePermissions } from "@/hooks/security/usePermissions";
import { useCopyToClipboard } from "@/hooks/ui/useCopyToClipboard";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { type KubeAction, neededGrant } from "@/types/permissions";

import { type DetailKey, KEY_HINTS, type KeyHint } from "./detailKeys";

export interface DetailAction {
  id: string;
  label: string;
  icon: LucideIcon;
  run: () => void;
  /** The key that does the same. */
  key?: DetailKey;
  /** The RBAC check; a denied action is disabled and says why. */
  permission?: KubeAction;
  danger?: boolean;
  /** Stays a button at every width (a pod's shell, a node's cordon). */
  pinned?: boolean;
  /** Only its icon below a medium width, its label in the tooltip. */
  iconOnlyNarrow?: boolean;
  /** Why it can't run at all now (the object is gone): it is disabled and says so. */
  unavailable?: string;
  /** The user may not, by a check the page made itself (not permission): disabled as PermissionGate disables it. */
  refused?: ActionRefusal;
}

/** Why the user may not run an action, as PermissionGate says it. */
export interface ActionRefusal {
  /** What they may not do, in PermissionGate's words: "delete deployments". */
  action: string;
  /** What would allow it, in one line: "Needs permission to delete … in shop". */
  needs: string;
  /** The server's account: the binding that would allow it. */
  reason?: string;
}

/** What a tooltip says: the action and its key. */
export function ActionTip({ label, shortcut }: { label: string; shortcut?: KeyHint }) {
  return (
    <span className="flex items-center gap-2 whitespace-nowrap">
      {label}
      {shortcut && <Kbd>{shortcut.label}</Kbd>}
    </span>
  );
}

/**
 * A header button with its key in the tooltip. PermissionGate clones it with
 * disabled and its own handlers when the action is denied; those go to the
 * button, and the gate's tooltip says why instead of this one. layout is
 * for the outermost element, so a hidden action leaves no gap.
 */
function ActionButton({ action, layout, disabled, className, onClick, onMouseDown, "aria-disabled": ariaDisabled, "aria-describedby": describedBy }: {
  action: DetailAction;
  layout?: string;
  disabled?: boolean;
  className?: string;
  onClick?: (e: React.MouseEvent) => void;
  onMouseDown?: (e: React.MouseEvent) => void;
  "aria-disabled"?: boolean;
  /** The tooltip that says why it is off (Tooltip passes it). */
  "aria-describedby"?: string;
}) {
  const Icon = action.icon;
  const shortcut = action.key ? KEY_HINTS[action.key] : undefined;
  const button = (
    <Button
      size="xs"
      variant={action.danger ? "danger" : "default"}
      onClick={onClick ?? action.run}
      onMouseDown={onMouseDown}
      disabled={disabled}
      aria-disabled={ariaDisabled}
      aria-describedby={describedBy}
      aria-keyshortcuts={shortcut?.aria}
      className={className}
      iconLeft={<Icon className="size-3.5" aria-hidden />}
    >
      <span className={action.iconOnlyNarrow ? "sr-only @xl:not-sr-only" : undefined}>{action.label}</span>
    </Button>
  );
  // Off, its wrapper's tooltip says why instead.
  if (disabled || ariaDisabled) return button;
  return <Tooltip content={<ActionTip label={action.label} shortcut={shortcut} />} placement="bottom-end" className={layout}>{button}</Tooltip>;
}

function GatedAction({ action, namespace, name, layout }: { action: DetailAction; namespace: string; name: string; layout?: string }) {
  if (action.unavailable) {
    // Held, not disabled: Tab reaches it and the focus or a tap shows why
    // (a finger has no hover). Pressed, it does nothing.
    return (
      <Tooltip content={action.unavailable} placement="bottom-end" className={layout} tap>
        <ActionButton action={action} aria-disabled onClick={(e) => e.preventDefault()} className="!cursor-not-allowed !opacity-50" />
      </Tooltip>
    );
  }
  const button = <ActionButton action={action} layout={layout} />;
  if (action.refused) return <Refused label={action.refused.action} reason={action.refused.reason ?? action.refused.needs} className={layout}>{button}</Refused>;
  if (!action.permission) return button;
  return (
    <PermissionGate action={action.permission} namespace={namespace} name={name} className={layout}>
      {button}
    </PermissionGate>
  );
}

export const DetailHeader = memo(function DetailHeader({ kindLabel, name, namespace, status, meta, actions, extras, sync, compact = false, back }: {
  kindLabel: string;
  name: string;
  /** The object's namespace, "" when cluster-scoped: for the permission checks. */
  namespace: string;
  status?: ReactNode;
  /** Namespace, age, node: the line under the name. */
  meta?: ReactNode;
  actions: DetailAction[];
  /** Menus of their own (extension actions, kubectl commands), after the pinned actions. */
  extras?: ReactNode;
  /** The sync strip, when it has something to say. */
  sync?: ReactNode;
  /** One line, every action in the menu. */
  compact?: boolean;
  /** The way back, at the start of the line in compact mode. */
  back?: ReactNode;
}) {
  const { copied, copy } = useCopyToClipboard(2000);
  const perms = usePermissions(actions.flatMap((a) => (a.permission ? [a.permission] : [])), { namespace, name });
  // In read-only mode nothing that changes the object is offered at all.
  const offered = actions.filter((a) => !a.permission || !perms.result(a.permission)?.readOnly);
  const pinned = compact ? [] : offered.filter((a) => a.pinned);
  const folded = compact ? offered : offered.filter((a) => !a.pinned);

  // A refused action in the menu says why under its label, where a tap or
  // the keyboard finds it: what it needs and where, in one line
  // (GatedAction's tooltip says it at length).
  const refusal = (permission: KubeAction) => {
    const r = perms.result(permission);
    if (r && !r.allowed) return neededGrant(r);
    return perms.loading ? t("permissionGate.checking") : t("permissionGate.notChecked");
  };
  const menu: MenuItem[] = folded.map((a) => {
    const Icon = a.icon;
    const refused = !!a.permission && !perms.can(a.permission);
    return {
      label: a.label,
      icon: <Icon />,
      onClick: a.run,
      variant: a.danger ? "danger" : "default",
      disabled: refused || !!a.unavailable || !!a.refused,
      description: a.unavailable ?? a.refused?.needs ?? (refused && a.permission ? refusal(a.permission) : undefined),
      shortcut: a.key ? KEY_HINTS[a.key].label : undefined,
    };
  });

  return (
    <header className={cn("kg-card-flat", compact ? "px-2 py-1.5" : "px-3 py-3 @xl:px-4 @xl:py-4")}>
      <div className={cn("flex items-center gap-x-3 gap-y-2", !compact && "flex-wrap")}>
        {/* flex-auto: the name's part is as wide as all of it would be, so the
            actions go below it when they don't fit beside the whole name, and
            never take its room. */}
        <div className={cn("flex min-w-0 items-center gap-2", compact ? "flex-1" : "flex-auto")}>
          {compact && back}
          {!compact && (
            <span className="hidden shrink-0 rounded border border-border bg-surface-inset px-2 py-0.5 text-xs font-medium text-content-tertiary @md:inline">{kindLabel}</span>
          )}
          {/* tabIndex -1: what the focus goes to when what had it goes, such as a problem a fix ended (ProblemBanner). */}
          <h1 tabIndex={-1} className={cn("min-w-0 truncate font-mono font-semibold text-content outline-none", compact ? "text-sm" : "text-base @xl:text-lg")} title={name}>
            <span className={cn("sr-only", !compact && "@md:hidden")}>{kindLabel} </span>
            {name}
          </h1>
          {!compact && (
            <Tooltip content={copied ? t("resourceDetail.copied") : t("resourceDetail.copyName")}>
              <button
                type="button"
                onClick={() => void copy(name)}
                className="shrink-0 rounded p-0.5 text-content-tertiary transition-colors hover:text-content-secondary"
                aria-label={t("resourceDetail.copyResourceName")}
              >
                {copied ? <Check className="size-4 text-status-success" aria-hidden /> : <Copy className="size-4" aria-hidden />}
              </button>
            </Tooltip>
          )}
          {/* On a phone the state goes under the name, which needs the room. */}
          {status && <span className={cn("shrink-0", !compact && "hidden @xl:inline-flex")}>{status}</span>}
        </div>

        {/* Beside the name on a wide page when they fit there; below it
            otherwise. Below a wide page the row is there from the start, so
            actions that appear once permissions load don't move the page. */}
        <div className={cn("flex flex-wrap items-center gap-1.5", compact ? "shrink-0" : "min-h-6 w-full @5xl:w-auto @5xl:max-w-full @5xl:shrink-0")}>
          {pinned.map((a) => <GatedAction key={a.id} action={a} namespace={namespace} name={name} />)}
          {!compact && extras}
          {!compact && folded.map((a) => (
            <GatedAction key={a.id} action={a} namespace={namespace} name={name} layout="hidden @2xl:inline-flex" />
          ))}
          {menu.length > 0 && (
            <div className={cn(!compact && "@2xl:hidden")}>
              <DropdownMenu
                trigger={
                  <button type="button" className="kg-btn min-h-6 px-2 text-xs" aria-label={t("resourceDetail.moreActions")}>
                    <MoreHorizontal className="size-4" aria-hidden />
                  </button>
                }
                items={menu}
                // Below the name the button is on the left, so the menu opens to the right; in compact mode it ends
                // the line. In a portal, which keeps it on the screen.
                align={compact ? "end" : "start"}
                portal
                className={menu.some((i) => i.type !== "separator" && i.description) ? "w-72" : "w-56"}
              />
            </div>
          )}
        </div>
      </div>

      {/* gap-y-2: its links are 24 px tall in 16 px lines (DrillableLink), so wrapped lines' links touch but don't overlap. */}
      {!compact && (meta || status) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-content-tertiary">
          {status && <span className="@xl:hidden">{status}</span>}
          {meta}
        </div>
      )}
      {!compact && sync}
    </header>
  );
});
