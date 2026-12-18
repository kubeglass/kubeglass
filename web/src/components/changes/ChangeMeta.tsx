// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Under a change: who made it, its revision, where KubeGlass read it when
 * it didn't see it happen, the Git commit when Argo CD or Flux made it, and
 * the button that reverts it (or why it can't be reverted).
 */
import { memo } from "react";
import { Link } from "react-router";

import { helmReleaseHref } from "@/components/applications/AppSource";
import { byText } from "@/components/changes/ChangeFields";
import { RevertChangeButton } from "@/components/changes/RevertChangeButton";
import { CommitLink } from "@/components/problems/ProblemEvidence";
import type { ChangeEntry } from "@/hooks/observability/useChanges";
import { useChangeCommit } from "@/hooks/operations/useChangeCommit";
import { useReadOnly } from "@/hooks/security/usePermissions";
import { t } from "@/i18n";

/** "revision 4 · from the ReplicaSet history · cause: …", as much as the change says. */
export function originText(c: Pick<ChangeEntry, "revision" | "source" | "cause" | "rollbackTo">): string {
  return [
    c.revision ? t("changes.revision", { revision: c.revision }) : "",
    c.source ? t(`changes.source.${c.source}`, { defaultValue: "" }) : "",
    // A rollback's cause ("Rollback to 1") is what the change already says.
    c.cause && !c.rollbackTo ? t("changes.cause", { cause: c.cause }) : "",
  ].filter(Boolean).join(" · ");
}

export const ChangeMeta = memo(function ChangeMeta({ change, extra = [] }: {
  change: ChangeEntry;
  /** More to say on the line, such as the exact time. */
  extra?: string[];
}) {
  const commit = useChangeCommit(change);
  const readOnly = useReadOnly();
  const line = [byText(change), originText(change), ...extra].filter(Boolean).join(" · ");
  // A release is rolled back with Helm, from its history.
  const helm = change.noRevert === "helm" && !readOnly && !!change.namespace;
  const why = change.noRevert && !readOnly && !helm ? t(`revert.cant.${change.noRevert}`, { defaultValue: "" }) : "";
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-xs text-content-tertiary">
        {line}
        {commit && <CommitLink commit={commit} />}
      </p>
      {helm ? (
        <Link to={helmReleaseHref(change.namespace ?? "", change.name, "history")} className="text-xs text-content-link hover:underline">
          {t("revert.rollBackHelm")}
        </Link>
      ) : why ? <p className="text-xs text-content-tertiary">{why}</p> : <RevertChangeButton change={change} />}
    </div>
  );
});
