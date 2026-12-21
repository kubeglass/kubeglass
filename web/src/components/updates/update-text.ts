// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import type { UpdateStatus } from "@/hooks/settings/useUpdates";
import { t } from "@/i18n";
import { timeAgo } from "@/lib/utils";

/** One sentence on the last update check, for Settings › About. */
export function updateSummary(s: UpdateStatus): string {
  if (!s.release) return t("updates.about.notRelease", { current: s.current });
  if (!s.enabled) return t("updates.about.off");
  const ago = timeAgo(s.checkedAt);
  if (s.available && s.latest) {
    // A check that failed after a good one still knows of the newer
    // release, but says the last try failed rather than "Checked".
    if (s.error) return t(s.error === "unreachable" ? "updates.about.availableUnreachable" : "updates.about.availableBadAnswer", { latest: s.latest, ago });
    return t("updates.about.available", { latest: s.latest, ago });
  }
  if (s.error) return t(s.error === "unreachable" ? "updates.about.unreachable" : "updates.about.badAnswer", { ago });
  if (s.latest) return t("updates.about.upToDate", { ago });
  return t("updates.about.never");
}
