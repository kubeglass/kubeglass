// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The Git commit behind a change Argo CD or Flux made. The change's field
 * manager is the controller, which says nothing about who or why; the app's
 * sync history has the revision it applied then, and its repository.
 */
import { useMemo } from "react";

import type { ChangeEntry } from "@/hooks/observability/useChanges";
import { useGitOpsSyncHistory, useResourceGitOpsOwner } from "@/hooks/operations/useGitOpsProviders";
import type { GitOpsSyncHistoryEntry } from "@/types/gitops-providers";

/** Field managers of the GitOps controllers that apply what Git has. */
const GITOPS_MANAGERS = new Set(["argocd-controller", "argocd-application-controller", "kustomize-controller", "helm-controller"]);

export function madeByGitOps(c: Pick<ChangeEntry, "manager"> | undefined): boolean {
  return !!c?.manager && GITOPS_MANAGERS.has(c.manager);
}

export interface ChangeCommit {
  /** The full revision: a commit SHA, or Flux's "main@sha1:…". */
  revision: string;
  /** The commit's first seven characters. */
  short: string;
  /** The commit on the Git host, when the repository is on one KubeGlass knows. */
  url?: string;
  /** The commit message, when the sync history has it. */
  message?: string;
}

/** The SHA in a revision: Flux writes "main@sha1:abc…", Argo CD the SHA. */
export function commitSha(revision: string): string | undefined {
  const sha = /(?:sha1:|^)([0-9a-f]{7,40})$/.exec(revision.trim());
  return sha?.[1];
}

/** The web address of a commit in repo, for GitHub, GitLab, Bitbucket and Gitea-style hosts. */
export function commitUrl(repo: string | undefined, sha: string): string | undefined {
  if (!repo) return undefined;
  let url = repo.trim().replace(/\.git$/, "").replace(/\/$/, "");
  const ssh = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+)$/.exec(url);
  if (ssh) url = `https://${ssh[1]}/${ssh[2]}`;
  if (!/^https?:\/\//.test(url)) return undefined;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return undefined;
  }
  if (host === "bitbucket.org") return `${url}/commits/${sha}`;
  if (host.includes("gitlab")) return `${url}/-/commit/${sha}`;
  if (host === "github.com" || host.includes("github") || host.includes("gitea") || host.includes("codeberg")) return `${url}/commit/${sha}`;
  return undefined;
}

/**
 * The sync that applied a change at time: the first one that finished at
 * or after it, give or take a few seconds of clock skew, or else the last
 * one before it.
 */
export function syncFor(history: readonly GitOpsSyncHistoryEntry[], time: string): GitOpsSyncHistoryEntry | undefined {
  const at = Date.parse(time) - 10_000;
  const sorted = [...history].filter((h) => h.revision).sort((a, b) => Date.parse(a.deployedAt) - Date.parse(b.deployedAt));
  return sorted.find((h) => Date.parse(h.deployedAt) >= at) ?? sorted.at(-1);
}

/** The commit behind c, when a GitOps controller made it and its app's history says which. */
export function useChangeCommit(c: ChangeEntry | undefined): ChangeCommit | undefined {
  const gitops = madeByGitOps(c);
  const owner = useResourceGitOpsOwner(gitops ? c?.kind : undefined, c?.namespace, c?.name);
  const { data: history } = useGitOpsSyncHistory(
    { namespace: owner?.appNamespace ?? "", name: owner?.appName ?? "", instance: owner?.instanceId, kind: owner?.appKind },
    { enabled: !!owner },
  );
  return useMemo(() => {
    if (!c || !owner) return undefined;
    const sync = history ? syncFor(history, c.time) : undefined;
    const revision = sync?.revision ?? owner.lastSyncCommit;
    if (!revision) return undefined;
    const sha = commitSha(revision);
    return {
      revision,
      short: (sha ?? revision).slice(0, 7),
      url: sha ? commitUrl(sync?.source, sha) : undefined,
      message: sync?.message,
    };
  }, [c, owner, history]);
}
