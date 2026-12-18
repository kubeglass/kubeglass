// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Copy, ExternalLink, SquareTerminal } from "lucide-react";

import { t } from "@/i18n";
import { keyLabel } from "@/lib/extension-keys";
import type { ExtensionAction, ExtensionWhen } from "@/lib/extensions";
import { isMac } from "@/lib/utils";

/** An action's icon: a link opens, a command runs (with a local shell) or is copied. */
export function actionIcon(a: ExtensionAction, localShell: boolean) {
  if (a.url) return <ExternalLink className="size-3.5" />;
  return localShell ? <SquareTerminal className="size-3.5" /> : <Copy className="size-3.5" />;
}

/** An action's name, with its key when it has one. */
export function actionLabel(a: ExtensionAction): string {
  return a.key ? `${a.name} (${keyLabel(a.key, isMac)})` : a.name;
}

/** when: in words: "contexts prod-* · namespaces payments · labels app=web". */
export function whenText(when: ExtensionWhen | undefined): string {
  if (!when) return "";
  const parts = [
    when.contexts?.length && t("extensionsEditor.preview.whenContexts", { list: when.contexts.join(", ") }),
    when.namespaces?.length && t("extensionsEditor.preview.whenNamespaces", { list: when.namespaces.join(", ") }),
    when.kinds?.length && t("extensionsEditor.preview.whenKinds", { list: when.kinds.join(", ") }),
    when.labels && t("extensionsEditor.preview.whenLabels", { selector: when.labels }),
  ].filter(Boolean);
  return parts.length ? t("extensionsEditor.preview.only", { where: parts.join(" · ") }) : "";
}
