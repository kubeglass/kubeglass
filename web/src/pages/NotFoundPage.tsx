// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * NotFoundPage - 404 catch-all page.
 *
 * Displayed when no route matches: nothing was looked up, so it says only
 * that there is no page at the address, and offers the way back, the
 * Overview and the command palette.
 */
import { ArrowLeft, Home, Search } from "lucide-react";
import { memo } from "react";
import { Link, useLocation, useNavigate } from "react-router";

import { Button, Kbd } from "@/components/ui";
import { t, Trans } from "@/i18n";
import { isMac } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

/**
 * Whether the tab has a page to go back to. Not a router key of "default":
 * a mistyped address in a tab is a fresh load with a real page before it.
 */
function canGoBack(): boolean {
  const nav = (window as { navigation?: { canGoBack?: boolean } }).navigation;
  return nav?.canGoBack ?? window.history.length > 1;
}

const NotFoundPage = memo(function NotFoundPage() {
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const navigate = useNavigate();
  const { pathname } = useLocation();

  return (
    <section className="flex flex-col items-center justify-center h-full gap-4 px-4 text-center animate-fade-in" aria-labelledby="not-found-heading">
      <div className="text-7xl sm:text-8xl font-black tracking-tighter kg-brand-glass select-none" aria-hidden="true">404</div>
      <div>
        <h1 id="not-found-heading" className="text-lg font-semibold text-content">{t("notFound.noPageHere")}</h1>
        <p className="text-sm text-content-secondary mt-1.5 max-w-md leading-relaxed">
          <Trans k="notFound.noPageAt" values={{ path: <code className="wrap-anywhere font-mono text-content">{pathname}</code> }} />
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-3 stagger-children">
        <Button
          type="button"
          // In a tab opened on this address there is nothing to go back to: the Overview then.
          onClick={() => void (canGoBack() ? navigate(-1) : navigate("/"))}
          className="text-sm flex items-center gap-2"
        >
          <ArrowLeft className="w-4 h-4" aria-hidden="true" />
          {t("notFound.goBack")}
        </Button>
        <Link
          to="/"
          className="kg-btn text-sm flex items-center gap-2"
        >
          <Home className="w-4 h-4" aria-hidden="true" />
          {t("notFound.dashboard")}
        </Link>
        <Button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          variant="primary"
          className="text-sm flex items-center gap-2"
          aria-label={t("notFound.searchResourcesUsingCommand")}
        >
          <Search className="w-4 h-4" aria-hidden="true" />
          {t("notFound.search")}
        </Button>
      </div>
      <div className="text-xs text-content-tertiary">
        <Trans
          k="notFound.searchHint"
          values={{
            shortcut: <Kbd aria-label={t("notFound.commandK")}>{isMac ? '⌘' : /* i18n-ignore */ 'Ctrl+'}K</Kbd>,
          }}
        />
      </div>
    </section>
  );
});

export { NotFoundPage };
export default NotFoundPage;
