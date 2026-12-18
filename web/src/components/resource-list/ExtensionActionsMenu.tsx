// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The extensions file's actions for one object, on its page: one button, or
 * a menu of several. With unavailable (the object was deleted) they show
 * off, with the reason on hover, on focus and on a tap. With offline
 * (KubeGlass doesn't answer) so do the commands it would run in its local
 * shell; links, and commands it copies, work without it.
 */
import { ChevronDown, Puzzle } from "lucide-react";
import { memo, useMemo } from "react";

import { actionIcon, actionLabel } from "@/components/extensions/actionDisplay";
import { Button, Tooltip } from "@/components/ui";
import { DropdownMenu } from "@/components/ui/DropdownMenu";
import { useClusterInfo } from "@/hooks/kube-query";
import { useExtensions } from "@/hooks/useExtensions";
import { t } from "@/i18n";
import type { KindDef } from "@/kinds/types";
import { actionsFor } from "@/lib/extensions";
import { useAppStore } from "@/stores/appStore";

import { actionObject, type ObjectLike, objectScene, runExtensionAction } from "./runExtensionAction";

export const ExtensionActionsMenu = memo(function ExtensionActionsMenu({ kind, obj, unavailable, offline }: { kind: KindDef; obj: ObjectLike | undefined; unavailable?: string; offline?: string }) {
  const { data: extensions } = useExtensions();
  const context = useAppStore((s) => s.currentContext);
  const { data: clusterInfo } = useClusterInfo();
  const localShell = clusterInfo?.localShellEnabled === true;
  const actions = useMemo(() => (obj ? actionsFor(extensions, kind, objectScene(kind, obj, context)) : []), [extensions, kind, obj, context]);
  if (!obj || actions.length === 0) return null;
  const run = (i: number) => runExtensionAction(actions[i]!, actionObject(kind, obj), context, localShell);
  const offOf = (a: (typeof actions)[number]) => unavailable ?? (a.command && localShell ? offline : undefined);
  if (actions.length === 1) {
    const a = actions[0]!;
    const off = offOf(a);
    // Off, it is held rather than disabled, as the header's actions are: Tab
    // reaches it, the focus or a tap shows why, and pressing it does nothing.
    const button = (
      <Button
        size="xs"
        onClick={off ? undefined : () => run(0)}
        aria-disabled={off ? true : undefined}
        className={off ? "!cursor-not-allowed !opacity-50" : undefined}
        iconLeft={actionIcon(a, localShell)}
        title={!off && a.command ? (localShell ? t("extensions.runsCommand") : t("extensions.copiesCommand")) : undefined}
        aria-keyshortcuts={off ? undefined : a.key?.replaceAll("-", "+")}
      >
        {actionLabel(a)}
      </Button>
    );
    return off ? <Tooltip content={off} placement="bottom-end" tap>{button}</Tooltip> : button;
  }
  if (unavailable) {
    return (
      <Tooltip content={unavailable} placement="bottom-end" tap>
        <Button size="xs" aria-disabled className="!cursor-not-allowed !opacity-50" iconLeft={<Puzzle className="size-3.5" aria-hidden />}>
          {t("extensions.actions")}
        </Button>
      </Tooltip>
    );
  }
  return (
    <DropdownMenu
      align="end"
      items={actions.map((a, i) => ({ label: actionLabel(a), icon: actionIcon(a, localShell), onClick: () => run(i), disabled: !!offOf(a), description: offOf(a) }))}
      // A native button, which the menu uses as its trigger; a Button would end up inside another button.
      trigger={
        <button type="button" className="kg-btn min-h-6 gap-1 px-2 py-0 text-xs">
          <Puzzle className="size-3.5" aria-hidden />
          {t("extensions.actions")}
          <ChevronDown className="size-3.5" aria-hidden />
        </button>
      }
    />
  );
});
