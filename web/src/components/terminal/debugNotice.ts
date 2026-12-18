// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { kubeToast } from "@/components/notifications/Toast";
import { t } from "@/i18n";

/**
 * Says, as a new debug container's shell or files open, that it can't read
 * its target's files: it doesn't run as root with SYS_PTRACE (Pod Security
 * baseline and restricted refuse that), nor as the target's user and group.
 */
export function warnDebuggerCantRead(name: string, target: string | undefined, readsTargetFiles: boolean): void {
  if (!target || readsTargetFiles) return;
  kubeToast.warning(t("debugDialog.cantRead", { name, container: target }));
}
