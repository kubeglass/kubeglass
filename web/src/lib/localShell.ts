// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { hasMessage, t } from "@/i18n";
import type { LocalShellOff } from "@/types/cluster";

/**
 * Why the server kept the shell on this computer off although it was asked
 * for (--local-shell, KUBEGLASS_ENABLE_LOCAL_SHELL or enable_local_shell),
 * the reason alone, or undefined for another code.
 */
export function localShellOffReason(off: string | undefined): string | undefined {
  const key = `settings.localShellWhy.${off}`;
  return off && hasMessage(key) ? t(key) : undefined;
}

/**
 * What Settings and the dock's picker say when the shell on this computer
 * was asked for and stayed off, or undefined when it wasn't refused.
 */
export function localShellRefusal(off: LocalShellOff | undefined): string | undefined {
  const why = localShellOffReason(off);
  return why ? t("settings.localShellOffBecause", { why }) : undefined;
}
