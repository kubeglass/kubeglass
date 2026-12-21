// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A banner for admins when a newer KubeGlass is out, with a button that
 * says how to update. Hiding it lasts until the next release: the hidden
 * version is kept in localStorage.
 */
import { ArrowUpCircle, X } from "lucide-react";
import { memo, useCallback, useState } from "react";

import { openUpdateDialog } from "@/components/updates/UpdateDialog";
import { useAvailableUpdate } from "@/hooks/settings/useUpdates";
import { t } from "@/i18n";
import { baseScoped } from "@/lib/base-path";

/** The localStorage key that holds the release whose banner was hidden. */
export const UPDATE_HIDDEN_KEY = "kubeglass-update-hidden";

function hiddenRelease(): string | null {
  try {
    return localStorage.getItem(baseScoped(UPDATE_HIDDEN_KEY));
  } catch {
    return null;
  }
}

export const UpdateBanner = memo(function UpdateBanner() {
  const status = useAvailableUpdate();
  const [hidden, setHidden] = useState(hiddenRelease);

  const hide = useCallback(() => {
    if (!status?.latest) return;
    setHidden(status.latest);
    try {
      localStorage.setItem(baseScoped(UPDATE_HIDDEN_KEY), status.latest);
    } catch {
      // Storage unavailable: hidden until the page reloads.
    }
  }, [status?.latest]);

  if (!status?.latest || hidden === status.latest) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="shrink-0 flex items-center gap-3 px-4 py-2 bg-accent-muted/50 border-b border-accent/20 text-xs text-content"
    >
      <ArrowUpCircle className="h-3.5 w-3.5 text-accent shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">
        <span className="font-medium">{t("updates.banner", { latest: status.latest })}</span>{" "}
        <span className="text-content-secondary">{t("updates.youHave", { current: status.current })}</span>
      </span>
      <button type="button" onClick={openUpdateDialog} className="shrink-0 whitespace-nowrap font-medium text-content-link hover:underline">
        {t("updates.howTo")}
      </button>
      <button
        type="button"
        onClick={hide}
        className="ml-auto shrink-0 p-1 rounded hover:bg-surface-inset transition-colors text-content-tertiary hover:text-content"
        aria-label={t("updates.hide")}
        title={t("updates.hide")}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
});
