// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { kubeToast } from "@/components/notifications/Toast";
import { t } from "@/i18n";
import { writeClipboard } from "@/lib/clipboard";

/** Copies text to the clipboard and says whether it worked. */
export function copyText(text: string): void {
  void writeClipboard(text).then(
    () => kubeToast.success(t("resourceList.copied", { text })),
    () => kubeToast.error(t("resourceList.copyFailed")),
  );
}
