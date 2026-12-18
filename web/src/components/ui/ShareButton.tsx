// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Check, Link2 } from "lucide-react";
import { memo, useCallback, useState } from "react";

import { kubeToast } from "@/components/notifications/Toast";
import { t } from "@/i18n";
import { writeClipboard } from "@/lib/clipboard";
/**
 * Copy-to-clipboard button that copies the current page URL.
 *
 * Designed for resource pages, investigation views, and filtered tables
 * so users can share exact views with teammates.
 */
export const ShareButton = memo(function ShareButton({
  className = "",
}: {
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async () => {
    try {
      await writeClipboard(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      kubeToast.error(t("resourceList.copyFailed"));
    }
  }, []);

  return (
    <button
      onClick={() => void handleCopy()}
      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-border-secondary hover:bg-surface-inset transition-colors text-content-secondary hover:text-content ${className}`}
      // Named by what it shows, Share (WCAG 2.5.3), with what it does as its description.
      aria-label={copied ? t("share.linkCopiedToClipboard") : undefined}
      title={t("share.copyShareableLink")}
    >
      {copied ? (
        <>
          <Check className="w-3.5 h-3.5 text-status-success" aria-hidden />
          {t("common.copied")}
        </>
      ) : (
        <>
          <Link2 className="w-3.5 h-3.5" aria-hidden />
          {t("share.share")}
        </>
      )}
    </button>
  );
});
