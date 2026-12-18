// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A button that opens the revert dialog for a change KubeGlass can undo.
 * It asks first whether the user may make the change a revert makes (patch
 * the object, or create it again for one that was deleted), as the
 * object's own actions do: a refused revert is disabled, never the main
 * button, and says why.
 */
import { Undo2 } from "lucide-react";
import { memo, useId, useMemo, useState } from "react";

import { RevertChangeDialog } from "@/components/changes/RevertChangeDialog";
import { kubeToast } from "@/components/notifications/Toast";
import { Refused } from "@/components/PermissionGate";
import type { ChangeEntry } from "@/hooks/observability/useChanges";
import { useCanIResult } from "@/hooks/security/useCanI";
import { useReadOnly } from "@/hooks/security/usePermissions";
import { t } from "@/i18n";
import { type PageCommand, usePageCommand } from "@/lib/page-commands";
import { cn } from "@/lib/utils";
import type { PermissionCheck, PermissionResult } from "@/types";
import { neededGrant } from "@/types/permissions";

/** Whether the revert button shows for c. */
export function canRevert(c: ChangeEntry | undefined, readOnly: boolean): c is ChangeEntry {
  return !!c && !!c.revertible && !c.reverted && !readOnly && (c.action === "updated" || c.action === "deleted");
}

/**
 * What reverting c asks the API server to allow (internal/changes Revert):
 * a merge patch of the object, or creating it again for one that was
 * deleted. With name, asked about the object itself.
 */
export function revertCheck(c: ChangeEntry, name?: string): PermissionCheck {
  const base = { resource: c.resource, group: c.group ?? "", namespace: c.namespace ?? "" };
  return c.action === "deleted" ? { verb: "create", ...base } : { verb: "patch", ...base, ...(name ? { name } : {}) };
}

/**
 * The refusal of reverting c, or undefined while it is allowed or not yet
 * known. It asks about c's namespace, which every change there shares, and
 * about the object only when the namespace refuses, as a Role can name it.
 */
export function useRevertRefusal(c: ChangeEntry, enabled: boolean): PermissionResult | undefined {
  const wide = useCanIResult(enabled ? revertCheck(c) : null);
  const byName = enabled && wide?.allowed === false && c.action !== "deleted";
  const own = useCanIResult(byName ? revertCheck(c, c.name) : null);
  if (!enabled || wide?.allowed !== false) return undefined;
  if (c.action === "deleted") return wide;
  return own?.allowed === false ? own : undefined;
}

export const RevertChangeButton = memo(function RevertChangeButton({ change, primary = false, command = false, className }: {
  change: ChangeEntry;
  /** The suggested fix for a problem, drawn as the main button when the user may revert it. */
  primary?: boolean;
  /** Offered in the command palette too, while on screen: the problem banner's fix on an object's page. */
  command?: boolean;
  className?: string;
}) {
  const readOnly = useReadOnly();
  const [open, setOpen] = useState(false);
  const offered = canRevert(change, readOnly);
  const refused = useRevertRefusal(change, offered);
  const restore = change.action === "deleted";
  // Named as the button; refused, it says why, as the button's tooltip does.
  const commandId = useId();
  const pageCommand = useMemo<PageCommand | undefined>(() => {
    if (!command || !offered) return undefined;
    const object = `${change.kind}/${change.name}`;
    const label = restore ? t("revert.restore") : t("revert.revertChange");
    const run = refused
      ? () => kubeToast.refused(restore ? t("revert.refusedRestore", { object }) : t("revert.refusedChange", { object }), refused.requiredBinding || neededGrant(refused))
      : () => setOpen(true);
    return { label, description: object, words: "revert change undo restore", icon: Undo2, run };
  }, [command, offered, change.kind, change.name, restore, refused]);
  usePageCommand(commandId, pageCommand);
  if (change.reverted) return <span className={cn("text-xs text-content-tertiary", className)}>{t("revert.reverted")}</span>;
  if (!offered) return null;
  const button = (
    <button
      type="button"
      className={cn(primary && !refused ? "kg-btn-primary" : "kg-btn", "px-2 py-1 text-xs", className)}
      onClick={(e) => { e.stopPropagation(); setOpen(true); }}
    >
      <Undo2 className="size-3.5" aria-hidden />
      {restore ? t("revert.restore") : t("revert.revertChange")}
    </button>
  );
  if (refused) {
    const object = `${change.kind}/${change.name}`;
    return (
      <Refused label={restore ? t("revert.refusedRestore", { object }) : t("revert.refusedChange", { object })} reason={refused.requiredBinding || neededGrant(refused)}>
        {button}
      </Refused>
    );
  }
  return (
    <>
      {button}
      {open && <RevertChangeDialog change={change} open={open} onClose={() => setOpen(false)} />}
    </>
  );
});
