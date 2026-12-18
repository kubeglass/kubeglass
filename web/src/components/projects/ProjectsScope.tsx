// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What the Projects page and a project's page say when KubeGlass can't
 * list namespaces: which namespaces the projects come from (those under
 * Settings › Clusters › Allowed namespaces the user may read), so a
 * project may have more, and which of those it couldn't read. With none
 * named, what to do instead of an error.
 */
import { Info, RotateCw, Settings } from "lucide-react";
import { memo, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";

import { Refused } from "@/components/PermissionGate";
import { Button } from "@/components/ui";
import { type LabelAccess, labelBinding, labelState } from "@/hooks/cluster/useLabelAccess";
import type { ProjectsScope } from "@/hooks/cluster/useProjects";
import { sentenceGap, t, Trans } from "@/i18n";
import { kindsText } from "@/lib/kinds-text";

export const CLUSTER_SETTINGS = "/settings?tab=cluster";

const settingsLink = (children: ReactNode) => <Link to={CLUSTER_SETTINGS} className="text-content-link hover:underline">{children}</Link>;

/** Settings › Clusters › Allowed namespaces as a link, in a message whose <settings> tag holds it. */
export function WithSettingsLink({ k, count }: { k: string; count?: number }) {
  return <Trans k={k} params={count === undefined ? undefined : { count }} tags={{ settings: settingsLink }} />;
}

/** The named namespaces KubeGlass couldn't read, by why: "" when it read them all. */
export function unreadText(scope: Pick<ProjectsScope, "refused" | "missing" | "failed">): string {
  return [
    scope.refused.length > 0 && t("projects.scope.refused", { count: scope.refused.length, namespaces: kindsText(scope.refused, 3) }),
    scope.missing.length > 0 && t("projects.scope.missing", { count: scope.missing.length, namespaces: kindsText(scope.missing, 3) }),
    scope.failed.length > 0 && t("projects.scope.failed", { namespaces: kindsText(scope.failed, 3) }),
  ].filter(Boolean).join(sentenceGap());
}

/**
 * Where the projects come from, as a note over what they show: text is
 * the message for the namespaces read (projects.scope.note on the list,
 * projects.page.scope on a project's page).
 */
export const ProjectsScopeNote = memo(function ProjectsScopeNote({ scope, text, onRetry }: { scope: ProjectsScope; text: string; onRetry?: () => void }) {
  const unread = unreadText(scope);
  return (
    <div role="note" className="flex items-start gap-2 rounded-md border border-border bg-surface-inset px-3 py-2 text-xs text-content-secondary">
      <Info className="mt-px size-3.5 shrink-0 text-content-tertiary" aria-hidden />
      <p className="min-w-0 flex-1">
        {scope.read.length > 0 ? <WithSettingsLink k={text} count={scope.read.length} /> : <WithSettingsLink k="projects.scope.noneRead" />}
        {unread && <>{sentenceGap()}{unread}</>}
        {scope.failed.length > 0 && onRetry && (
          <>
            {" "}
            <button type="button" onClick={onRetry} className="kg-hit inline-flex items-center gap-1 font-medium text-content-link hover:underline">
              <RotateCw className="size-3" aria-hidden />
              {t("listState.tryAgain")}
            </button>
          </>
        )}
      </p>
    </div>
  );
});

/**
 * A button that changes which namespaces are in a project (making names a
 * new one), or, when the user may not, disabled with the app's words for
 * a refusal: what they may not do, why and the binding that would let
 * them (making, to label any namespace; else one of the project's).
 */
export function ChangeButton({ allowed, access, making = false, project = [], children }: { allowed: boolean; access: LabelAccess; making?: boolean; project?: readonly string[]; children: ReactNode }) {
  if (allowed) return children;
  const binding = making ? access.clusterBinding : labelBinding(access, project.find((ns) => labelState(access, ns) === "no")) ?? access.clusterBinding;
  const reason = [making ? t("projects.access.newRefused") : t("projects.access.editRefused"), binding].filter(Boolean).join("\n\n");
  return <Refused label={t("projects.access.action")} reason={reason}>{children}</Refused>;
}

/** The button to the setting that names the namespaces the user works in. */
export function OpenClusterSettings() {
  const navigate = useNavigate();
  return (
    <Button size="sm" variant="primary" iconLeft={<Settings className="size-3.5" aria-hidden />} onClick={() => void navigate(CLUSTER_SETTINGS)}>
      {t("projects.unnamed.open")}
    </Button>
  );
}
