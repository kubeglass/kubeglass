// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { t } from "@/i18n";

export const RECOVERY_COPY = {
  get waitingTitle() { return t("recovery.waitingForConnection"); },
  get disconnectedDescription() { return t("recovery.kubeglassCanTReach"); },
  get autoRecoverDetail() { return t("recovery.autoRecoverDetail"); },
  get autoRecoverStatus() { return t("recovery.retrying"); },
} as const;
