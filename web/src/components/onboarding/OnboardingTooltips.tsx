// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * OnboardingTooltips - Contextual tips shown to new users
 * that guide them through features as they explore.
 * Auto-dismisses once a user has seen a tip, kept in the browser (see app-storage).
 */
import {
  ChevronRight,
  Lightbulb,
  X,
} from "lucide-react";
import { useCallback, useState } from "react";

import { t } from "@/i18n";
import { appStorage } from "@/lib/app-storage";
import { type DockAction, dockKeyHint, keyHere } from "@/lib/extension-keys";
import { shouldShowOnboardingTips } from "@/lib/onboarding";
import { useFleetStore } from "@/stores/fleetStore";
interface Tip {
  id: string;
  title: string;
  description: string;
  /** The page it shows on (tipsPage). */
  trigger: "dashboard" | "resource-list";
  position?: "top" | "bottom" | "left" | "right";
}

const TIPS: Tip[] = [
  {
    id: "tip-cmd-palette",
    get title() { return t("tips.searchByOutcome"); },
    get description() { return t("tips.paletteJumpKey", { key: keyHere("Mod-K") }); },
    trigger: "dashboard",
  },
  {
    id: "tip-keyboard-nav",
    get title() { return t("common.keyboardShortcuts"); },
    get description() { return t("tips.useJKTo"); },
    trigger: "resource-list",
  },
  {
    id: "tip-terminal",
    get title() { return t("tips.integratedTerminal"); },
    get description() {
      const key = (action: DockAction) => dockKeyHint(action)?.label ?? "";
      return t("tips.terminalKeys", { toggle: key("togglePanel"), split: key("splitH"), broadcast: key("broadcast") });
    },
    trigger: "dashboard",
  },
];

const STORAGE_KEY = "kg-dismissed-tips";

function getDismissedTips(): Set<string> {
  try {
    return new Set(JSON.parse(appStorage.getItem(STORAGE_KEY) || "[]") as string[]);
  } catch { /* localStorage parse failed - treat all tips as undismissed */ return new Set(); }
}

function dismissTip(id: string) {
  const dismissed = getDismissedTips();
  dismissed.add(id);
  appStorage.setItem(STORAGE_KEY, JSON.stringify([...dismissed]));
}

/**
 * The page a path is for tips: "dashboard" for the Overview, "resource-list"
 * for a kind's list (/resources/pods), where j and k move between rows, and
 * otherwise the first segment ("resources" for the kinds index and an
 * object's page).
 */
export function tipsPage(pathname: string): string {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 0) return "dashboard";
  if (parts[0] === "resources" && parts.length === 2) return "resource-list";
  return parts[0]!;
}

/** Tips for the page at pathname, on the first visits after the tour. */
export function OnboardingTooltips({ pathname }: { pathname: string }) {
  const currentPage = tipsPage(pathname);
  const tourCompleted = useFleetStore((s) => s.tourCompleted);
  const visitCount = useFleetStore((s) => s.visitCount);
  const [dismissed, setDismissed] = useState<Set<string>>(getDismissedTips);

  // The page's tips, counted whole; it shows the first not dismissed, so Next moves on by dismissing.
  const pageTips = TIPS.filter((tip) => tip.trigger === currentPage);
  const activeTips = pageTips.filter((tip) => !dismissed.has(tip.id));

  const handleDismiss = useCallback((id: string) => {
    dismissTip(id);
    setDismissed((prev) => new Set([...prev, id]));
  }, []);

  const handleDismissAll = useCallback(() => {
    TIPS.forEach((tip) => dismissTip(tip.id));
    setDismissed(new Set(TIPS.map((tip) => tip.id)));
  }, []);

  if (!shouldShowOnboardingTips({ visitCount, tourCompleted, activeTipCount: activeTips.length })) return null;

  const tip = activeTips[0];
  if (!tip) return null;

  return (
    <div className="fixed bottom-4 right-4 z-40 max-w-sm motion-safe:animate-slide-up" role="status">
      <div className="bg-surface-elevated border border-accent/20 rounded-xl shadow-dropdown overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-2.5 bg-accent-muted/30 border-b border-accent/10">
          <div className="flex items-center gap-2">
            <Lightbulb className="w-4 h-4 text-accent" />
            <span className="text-xs font-semibold text-accent">{t("tips.proTip")}</span>
            {pageTips.length > 1 && (
              <span className="text-xs text-content-tertiary">
                {pageTips.indexOf(tip) + 1}/{pageTips.length}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={handleDismissAll}
              className="text-xs text-content-tertiary hover:text-content-secondary transition-colors px-1"
            >
              {t("tips.skipAll")}
            </button>
            <button
              onClick={() => handleDismiss(tip.id)}
              className="p-1 rounded hover:bg-surface-inset text-content-tertiary hover:text-content transition-colors"
              aria-label={t("tips.dismissTip")}
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        </div>

        {/* Content */}
        <div className="px-4 py-3">
          <h3 className="text-sm font-semibold text-content">{tip.title}</h3>
          <p className="text-xs text-content-secondary mt-1 leading-relaxed">{tip.description}</p>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-4 py-2 border-t border-border">
          <button
            onClick={() => handleDismiss(tip.id)}
            className="text-xs text-content-tertiary hover:text-content-secondary transition-colors"
          >
            {t("tips.gotIt")}
          </button>
          {activeTips.length > 1 && (
            <button
              onClick={() => handleDismiss(tip.id)}
              className="flex items-center gap-1 text-xs text-accent hover:text-accent-hover transition-colors font-medium"
            >
              {t("tips.nextTip")}
              <ChevronRight className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
