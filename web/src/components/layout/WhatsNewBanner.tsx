// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Dismissible banner shown after an app version upgrade to highlight
 * new features. Checks the current app version (the server's, see
 * lib/app-version) against the last dismissed version stored in
 * localStorage. For a release the user hasn't dismissed it for, the
 * banner appears until they do. A browser's first visit marks the
 * version as dismissed (lib/whats-new), since nothing came before it.
 */
import { Sparkles, X } from "lucide-react";
import { memo, useCallback, useState } from "react";

import { t, tList } from "@/i18n";
import { APP_VERSION, isRelease } from "@/lib/app-version";
import { baseScoped } from "@/lib/base-path";
import { GITHUB_URL } from "@/lib/constants";
import { WHATS_NEW_KEY as STORAGE_KEY } from "@/lib/whats-new";

/**
 * The release whatsNew.highlights describe. Change it with them when the
 * next release has its own; any other release shows a link to its release
 * notes rather than another release's news.
 */
export const HIGHLIGHTS_VERSION = "1.1.0";

/** version without its "v" and pre-release: v1.0.0-rc.1 is 1.0.0. */
const releaseOf = (version: string) => version.replace(/^v/, "").replace(/-.*$/, "");

/** A release's notes on GitHub, under its tag, which starts with a "v" (the binaries' version doesn't). */
const notesOf = (version: string) => `${GITHUB_URL}/releases/tag/v${version.replace(/^v/, "")}`;

export const WhatsNewBanner = memo(function WhatsNewBanner() {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(baseScoped(STORAGE_KEY)) === APP_VERSION;
    } catch {
      return false;
    }
  });

  const handleDismiss = useCallback(() => {
    setDismissed(true);
    try {
      localStorage.setItem(baseScoped(STORAGE_KEY), APP_VERSION);
    } catch {
      // Storage unavailable - dismiss in-memory only
    }
  }, []);

  // Only for a release, until it is dismissed.
  if (!isRelease(APP_VERSION) || dismissed) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="shrink-0 flex items-center gap-3 px-4 py-2 bg-accent-muted/50 border-b border-accent/20 text-xs text-content"
    >
      <Sparkles className="h-3.5 w-3.5 text-accent shrink-0" aria-hidden="true" />
      <span className="shrink-0 whitespace-nowrap font-medium">{t("whatsNew.title", { APP_VERSION })}</span>
      {releaseOf(APP_VERSION) === HIGHLIGHTS_VERSION ? (
        <span className="text-content-secondary truncate">
          {tList("whatsNew.highlights").join(" · ")}
        </span>
      ) : (
        <a href={notesOf(APP_VERSION)} target="_blank" rel="noopener noreferrer" className="truncate text-content-link hover:underline">
          {t("whatsNew.changelog")}
        </a>
      )}
      <button
        onClick={handleDismiss}
        className="ml-auto shrink-0 p-1 rounded hover:bg-surface-inset transition-colors text-content-tertiary hover:text-content"
        aria-label={t("whatsNew.dismiss")}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
});
