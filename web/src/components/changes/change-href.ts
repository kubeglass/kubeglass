// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { helmReleaseHref } from "@/components/applications/AppSource";
import type { ChangeEntry } from "@/hooks/observability/useChanges";
import { HELM_RELEASE_KIND } from "@/lib/change-text";

/**
 * Where a Helm release's change leads: the release's history, since a
 * release has no object page. Undefined for other changes, and for a
 * release that was uninstalled.
 */
export function helmChangeHref(c: Pick<ChangeEntry, "kind" | "group" | "namespace" | "name" | "action">): string | undefined {
  if (c.kind !== HELM_RELEASE_KIND || c.group !== "helm.sh" || c.action === "deleted") return undefined;
  return helmReleaseHref(c.namespace ?? "", c.name, "history");
}
