// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useCommandDialog } from "@/components/extensions/runCommand";
import type { KindDef } from "@/kinds/types";
import { type ActionObject, actionUrl, type ExtensionAction, type Scene } from "@/lib/extensions";

/**
 * Does an extensions file action: opens its address in a new tab, or, for
 * a command, shows it in a dialog that runs it in a local shell tab (with
 * --local-shell) or copies it, so the command is read before it is used.
 */
export function runExtensionAction(a: ExtensionAction, obj: ActionObject, context: string, localShell: boolean): void {
  const url = actionUrl(a, obj, context);
  if (url) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  if (!a.command) return;
  useCommandDialog.getState().open({ action: a, obj, context, mode: localShell ? "run" : "copy" });
}

interface Container {
  name: string;
}

/** An object with what placeholders and when: read from it. */
export interface ObjectLike {
  apiVersion?: string;
  metadata: { name: string; namespace?: string; uid?: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  spec?: unknown;
}

/** A pod's containers, or the ones a workload's pod template has. */
function containersOf(spec: unknown): string[] {
  const s = spec as { containers?: Container[]; template?: { spec?: { containers?: Container[] } }; jobTemplate?: { spec?: { template?: { spec?: { containers?: Container[] } } } } } | undefined;
  const list = s?.containers ?? s?.template?.spec?.containers ?? s?.jobTemplate?.spec?.template?.spec?.containers ?? [];
  return list.map((c) => c.name).filter(Boolean);
}

/** An object as an action's placeholders read it. */
export function actionObject(kind: Pick<KindDef, "kind" | "resource" | "group" | "version">, obj: ObjectLike): ActionObject {
  const m = obj.metadata;
  const version = obj.apiVersion ? obj.apiVersion.slice(obj.apiVersion.indexOf("/") + 1) : kind.version;
  return {
    kind: kind.kind, name: m.name, namespace: m.namespace, uid: m.uid, labels: m.labels, annotations: m.annotations,
    resource: kind.resource, group: kind.group, version, containers: containersOf(obj.spec),
  };
}

/** Where an object is, for its entries' when:. */
export function objectScene(kind: KindDef, obj: ObjectLike, context: string): Scene {
  return { context, namespace: obj.metadata.namespace ?? "", kind, labels: obj.metadata.labels ?? {} };
}
