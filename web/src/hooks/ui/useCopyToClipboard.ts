// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useCallback, useEffect, useRef, useState } from "react";

import { writeClipboard } from "@/lib/clipboard";

/** Clipboard copy hook returning `{ copy, copied }` with auto-resetting feedback state. */
export function useCopyToClipboard(feedbackMs = 1500) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clear any pending timer on unmount.
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const copy = useCallback(
    async (text: string): Promise<boolean> => {
      try {
        await writeClipboard(text);
        setCopied(true);

        // Clear any previous timer before setting a new one.
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
        }
        timerRef.current = setTimeout(() => {
          setCopied(false);
          timerRef.current = null;
        }, feedbackMs);

        return true;
      } catch {
        // The browser copied neither way; the caller says so.
        return false;
      }
    },
    [feedbackMs]
  );

  return { copied, copy };
}
