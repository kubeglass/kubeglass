// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Inline banner displayed on the resource detail page when the resource is
 * managed by a GitOps application (ArgoCD / Flux CD).
 * The component reads from the global ownership index cached by React Query,
 * so there is zero additional network overhead - the data is already warm.
 */
import { ArrowRight, GitBranch, GitCommit } from "lucide-react";
import { memo } from "react";
import { useNavigate } from "react-router";

import {
  HealthBadge,
  ProviderBadge,
  SyncBadge,
} from "@/components/gitops/GitOpsBadges";
import { useResourceGitOpsOwner } from "@/hooks/operations/useGitOpsProviders";
import { t } from "@/i18n";
import { cn, timeAgo } from "@/lib/utils";
interface Props {
  kind: string | undefined;
  namespace: string | undefined;
  name: string | undefined;
}

/**
 * Shows a GitOps ownership banner if the given resource is managed by
 * a detected GitOps controller. Renders nothing if the resource is not
 * GitOps-managed or if no controllers are detected.
 */
export const GitOpsOwnershipBanner = memo(function GitOpsOwnershipBanner({
  kind,
  namespace,
  name,
}: Props) {
  const owner = useResourceGitOpsOwner(kind, namespace, name);
  const navigate = useNavigate();

  if (!owner) return null;

  const providerColor =
    owner.provider === "argocd"
      ? "border-gitops-argocd/20 bg-gitops-argocd/5"
      : "border-gitops-flux/20 bg-gitops-flux/5";

  return (
    <div
      className={cn(
        "flex items-center gap-3 rounded-lg border px-4 py-2.5 text-xs flex-wrap",
        providerColor,
      )}
      role="status"
      aria-label={t("gitopsOwnership.aria", { provider: owner.provider === "argocd" ? "Argo CD" : "Flux", app: owner.appName })}
    >
      {/* Provider + app name */}
      <div className="flex items-center gap-2">
        <GitBranch
          className={cn(
            "h-4 w-4 shrink-0",
            owner.provider === "argocd" ? "text-gitops-argocd" : "text-gitops-flux",
          )}
          aria-hidden="true"
        />
        <span className="text-content-tertiary">{t("gitopsOwnership.managedBy")}</span>
        <ProviderBadge kind={owner.provider} size="sm" instanceId={owner.instanceId} />
        <button
          onClick={() => void navigate("/apps?tab=gitops")}
          className="font-medium text-content-primary hover:text-accent transition-colors"
        >
          {owner.appName}
        </button>
      </div>

      {/* Divider */}
      <span className="hidden @xl:block w-px h-4 bg-border" aria-hidden="true" />

      {/* Sync + Health badges */}
      <div className="flex items-center gap-2">
        <SyncBadge status={owner.syncStatus} size="sm" />
        <HealthBadge status={owner.healthStatus} size="sm" />
      </div>

      {/* Last sync info */}
      {(owner.lastSyncedAt || owner.lastSyncCommit) && (
        <>
          <span className="hidden @2xl:block w-px h-4 bg-border" aria-hidden="true" />
          <div className="hidden @2xl:flex items-center gap-2 text-content-tertiary">
            {owner.lastSyncCommit && (
              <span className="flex items-center gap-1 font-mono" title={owner.lastSyncCommit}>
                <GitCommit className="h-3 w-3" />
                {owner.lastSyncCommit.substring(0, 7)}
              </span>
            )}
            {owner.lastSyncedAt && (
              <span>{timeAgo(owner.lastSyncedAt)}</span>
            )}
          </div>
        </>
      )}

      {/* Link to GitOps dashboard */}
      <button
        onClick={() => void navigate("/apps?tab=gitops")}
        className="ml-auto flex items-center gap-1 text-content-tertiary hover:text-accent transition-colors"
        title={t("gitopsOwnership.viewInGitopsDashboard")}
      >
        <ArrowRight className="h-3 w-3" />
      </button>
    </div>
  );
});
