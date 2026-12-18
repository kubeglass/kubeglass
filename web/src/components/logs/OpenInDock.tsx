// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * "Open in the dock", at the end of a Logs tab's toolbar: the same logs in a
 * dock tab, which stays open beside shells while the page changes.
 */
import { PanelBottomOpen } from "lucide-react";

import { t } from "@/i18n";

export function OpenInDock({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      title={t("dock.openInDockHint")}
      className="kg-btn h-8 gap-1 rounded-md px-2 text-xs @3xl/logs:h-7 @3xl/logs:px-1.5"
    >
      <PanelBottomOpen className="size-3.5 shrink-0" aria-hidden="true" />
      <span>{t("dock.openInDock")}</span>
    </button>
  );
}
