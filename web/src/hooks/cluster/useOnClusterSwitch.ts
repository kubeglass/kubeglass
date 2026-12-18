// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useEffect, useEffectEvent, useState } from "react";

import { useOnChange } from "@/hooks/useOnChange";
import { useAppStore } from "@/stores/appStore";

/**
 * Calls onSwitch with the cluster the tab moved to when it moves off the
 * one it showed as active turned on. For a dialog rendered beside the
 * pages, which unlike them stays mounted across a switch: opened on one
 * cluster, it closes rather than act on another, as ConfirmProvider does.
 */
export function useOnClusterSwitch(active: boolean, onSwitch: (to: string) => void): void {
  const current = useAppStore((s) => s.currentContext);
  const [openedOn, setOpenedOn] = useState(current);
  useOnChange(active, (on) => { if (on) setOpenedOn(current); });
  const switched = useEffectEvent(onSwitch);
  useEffect(() => {
    if (active && current !== openedOn) switched(current);
  }, [active, current, openedOn]);
}
