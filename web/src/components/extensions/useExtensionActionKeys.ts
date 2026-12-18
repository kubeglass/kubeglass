// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useEffect, useRef } from "react";

import { keyIsElsewhere } from "@/components/data-list/useListKeyboard";
import { actionLabel } from "@/components/extensions/actionDisplay";
import { kubeToast } from "@/components/notifications/Toast";
import { actionObject, type ObjectLike, objectScene, runExtensionAction } from "@/components/resource-list/runExtensionAction";
import { useClusterInfo } from "@/hooks/kube-query";
import { useExtensions } from "@/hooks/useExtensions";
import type { KindDef } from "@/kinds/types";
import { builtinKey, keyOf } from "@/lib/extension-keys";
import { actionsFor, worksOnOtherCluster } from "@/lib/extensions";
import { useAppStore } from "@/stores/appStore";

/**
 * Runs the extensions file's actions by their key (key: Shift-T) on obj:
 * the row a list's keyboard is on, or the object of a page. KubeGlass's
 * own keys at place come first. Call it after the page's other key
 * hooks, so a key they took is left alone. cluster is obj's when it is on
 * another cluster than the one open (a list of several): {context} is
 * that cluster, and only the actions that can act there run. With
 * unavailable (a page's object was deleted) an action's key runs nothing
 * and says why; with offline (KubeGlass doesn't answer), so does the key
 * of a command it would run in its local shell.
 */
export function useExtensionActionKeys(kind: KindDef | undefined, obj: ObjectLike | undefined, place: "lists" | "pages", enabled = true, cluster?: string, unavailable?: string, offline?: string): void {
  const { data: ext } = useExtensions();
  const current = useAppStore((s) => s.currentContext);
  const context = cluster || current;
  const elsewhere = context !== current;
  const { data: clusterInfo } = useClusterInfo();
  const localShell = clusterInfo?.localShellEnabled === true;
  const latest = useRef({ ext, kind, obj, context, elsewhere, localShell, unavailable, offline });
  useEffect(() => {
    latest.current = { ext, kind, obj, context, elsewhere, localShell, unavailable, offline };
  });
  const hasKeys = enabled && !!ext?.actions?.some((a) => a.key);
  useEffect(() => {
    if (!hasKeys) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || keyIsElsewhere(e)) return;
      const key = keyOf(e);
      if (!key || builtinKey(key, [place])) return;
      const { ext, kind, obj, context, elsewhere, localShell, unavailable: gone, offline } = latest.current;
      if (!kind || !obj) return;
      const action = actionsFor(ext, kind, objectScene(kind, obj, context)).find((a) => a.key === key && (!elsewhere || worksOnOtherCluster(a)));
      if (!action) return;
      e.preventDefault();
      const unavailable = gone ?? (action.command && localShell ? offline : undefined);
      if (unavailable) {
        kubeToast.refused(actionLabel(action), unavailable);
        return;
      }
      runExtensionAction(action, actionObject(kind, obj), context, localShell);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [hasKeys, place]);
}
