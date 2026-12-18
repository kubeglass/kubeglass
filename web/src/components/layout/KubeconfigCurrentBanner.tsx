// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Says that the kubeconfig's current context, the one kubectl uses, can't
 * be used, and why (a client certificate file that is gone, a cluster entry
 * it names that isn't there; internal/k8s ContextProblem), when KubeGlass
 * started on another context instead. The contexts list reads the file each
 * time, so the banner goes once the kubeconfig is fixed; dismissed, it stays
 * away in this tab for that context and reason.
 */
import { TriangleAlert, X } from "lucide-react";
import { memo, useState } from "react";

import { useContexts } from "@/hooks/kube-query";
import { t } from "@/i18n";

const STORAGE_KEY = "kg-kubeconfig-current-dismissed";

function dismissedKey(): string | null {
  try {
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export const KubeconfigCurrentBanner = memo(function KubeconfigCurrentBanner() {
  const { data: contexts } = useContexts();
  const [dismissed, setDismissed] = useState(dismissedKey);
  const broken = contexts?.find((c) => c.kubeconfigCurrent && c.problem);
  const key = broken ? `${broken.name}\n${broken.problem}` : "";
  if (!broken || dismissed === key) return null;
  const dismiss = () => {
    setDismissed(key);
    try {
      sessionStorage.setItem(STORAGE_KEY, key);
    } catch {
      // Storage unavailable: dismissed until the page reloads.
    }
  };
  return (
    <div role="status" className="flex shrink-0 items-start gap-2 border-b border-status-warning/20 bg-status-warning/10 px-3 py-1.5 text-xs text-content sm:px-4">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-status-warning" aria-hidden />
      <span className="min-w-0 flex-1 break-words">{t("kubeconfigCurrent.unusable", { name: broken.name, problem: broken.problem })}</span>
      <button
        type="button"
        onClick={dismiss}
        className="kg-hit shrink-0 rounded p-1 text-content-tertiary transition-colors hover:bg-surface-inset hover:text-content"
        aria-label={t("common.dismiss")}
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  );
});
