// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Dropdown menu for user identity, theme toggle, keyboard shortcuts, and sign-out. */
import {
  ArrowUpCircle,
  ExternalLink,
  Keyboard,
  LogOut,
  Monitor,
  Moon,
  RotateCcw,
  Settings,
  Shield,
  Sun,
  User,
  UserCheck,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef } from "react";
import { useNavigate } from "react-router";

import { confirm } from "@/components/dialogs/ConfirmDialog";
import { openUpdateDialog } from "@/components/updates/UpdateDialog";
import { useWhoAmI } from "@/hooks/security/usePermissions";
import { useAvailableUpdate } from "@/hooks/settings/useUpdates";
import { t } from "@/i18n";
import { OPEN_IMPERSONATE_EVENT } from "@/lib/app-events";
import { APP_VERSION } from "@/lib/app-version";
import { authSession, goToSignOutPage, ownsSession, signOut } from "@/lib/auth";
import { GITHUB_URL } from "@/lib/constants";
import { leaveLosses } from "@/lib/leave-guard";
import { standDownUnloadGuards, unloadHeld } from "@/lib/unload-guard";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

interface UserMenuProps {
  /** Whether the menu is open. */
  open: boolean;
  /** Callback to close the menu. */
  onClose: () => void;
}

/**
 * Derive a user-friendly initial from the user identity string.
 * Handles emails ("alice@example.com" -> "A"), OIDC subs, and local-user.
 */
export function getUserInitial(user: string | undefined): string {
  if (!user) return "?";
  // Strip "system:" prefix common in K8s service accounts
  const cleaned = user.replace(/^system:/, "");
  // Use first letter of first "word" segment
  const first = cleaned.split(/[@:.\-_/]/)[0];
  return (first?.[0] ?? "?").toUpperCase();
}

export const UserMenu = memo(function UserMenu({ open, onClose }: UserMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const setShortcutsModalOpen = useAppStore((s) => s.setShortcutsModalOpen);
  const impersonation = useAppStore((s) => s.impersonation);
  const stopImpersonating = useAppStore((s) => s.stopImpersonating);

  const { data: whoami, isLoading } = useWhoAmI();
  const isConnected = !!whoami?.user;
  const user = whoami?.user ?? t("userMenu.notConnected");
  const groups = whoami?.groups ?? [];
  const authMode = whoami?.authMode;
  const update = useAvailableUpdate();

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => {
      const items = menuRef.current?.querySelectorAll<HTMLElement>("[role='menuitem']:not([disabled])");
      items?.[0]?.focus();
    });
  }, [open]);

  const handleMenuKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>("[role='menuitem']:not([disabled])") ?? [],
    );
    if (items.length === 0) return;

    const currentIndex = items.findIndex((item) => item === document.activeElement);
    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % items.length : 0;
        items[nextIndex]?.focus();
        break;
      }
      case "ArrowUp": {
        event.preventDefault();
        const nextIndex = currentIndex >= 0 ? (currentIndex - 1 + items.length) % items.length : items.length - 1;
        items[nextIndex]?.focus();
        break;
      }
      case "Home":
        event.preventDefault();
        items[0]?.focus();
        break;
      case "End":
        event.preventDefault();
        items[items.length - 1]?.focus();
        break;
      case "Tab":
        onClose();
        break;
    }
  }, [onClose]);

  // In oidc and token modes KubeGlass ends its own session (and the
  // provider's, when it can). Behind an authenticating proxy, signing out
  // ends the proxy's session (logout_url).
  const ownSignIn = ownsSession(authSession());
  const logoutUrl = whoami?.logoutUrl;
  const handleSignOut = useCallback(() => {
    const go = () => {
      // Asked here already: the browser's "Leave site?" would hold the
      // sign-out at its prompt, and the session would end under it.
      standDownUnloadGuards();
      if (ownSignIn) signOut();
      else if (logoutUrl) goToSignOutPage(logoutUrl);
    };
    if (!ownSignIn && !logoutUrl) return;
    if (!unloadHeld()) {
      go();
      return;
    }
    void confirm({
      title: t("userMenu.unsavedTitle"),
      description: t("userMenu.unsavedBody"),
      confirmLabel: t("userMenu.signOut"),
      variant: "warning",
    }).then((ok) => {
      if (!ok) return;
      for (const guard of leaveLosses()) guard.onDiscard?.();
      go();
    });
  }, [ownSignIn, logoutUrl]);

  const handleShortcuts = useCallback(() => {
    setShortcutsModalOpen(true);
    onClose();
  }, [setShortcutsModalOpen, onClose]);

  const handleThemeToggle = useCallback(() => {
    setTheme(theme === "light" ? "dark" : theme === "dark" ? "system" : "light");
  }, [theme, setTheme]);

  if (!open) return null;

  return (
    <div
      ref={menuRef}
      className="kg-dropdown top-full right-0 mt-1 w-72 animate-fade-in"
      role="menu"
      tabIndex={-1}
      aria-label={t("userMenu.label")}
      onKeyDown={handleMenuKeyDown}
    >
      {/* User identity header */}
      <div className="px-4 py-3 border-b border-border">
        <div className="flex items-center gap-3">
          <div className={cn(
            "w-9 h-9 rounded-full text-sm font-semibold flex items-center justify-center shrink-0",
            isConnected
              ? "bg-accent-muted text-accent"
              : "bg-surface-inset text-content-tertiary border border-border"
          )}>
            {isLoading ? "\u2026" : isConnected ? getUserInitial(user) : <User className="w-4 h-4" />}
          </div>
          <div className="min-w-0 flex-1">
            <div className={cn(
              "text-sm font-semibold truncate",
              isConnected ? "text-content" : "text-content-secondary italic"
            )}>{user}</div>
            {authMode && (
            <div className="flex items-center gap-1.5 mt-0.5">
              <Shield className="w-3 h-3 text-content-tertiary shrink-0" />
              <span className="text-xs text-content-tertiary font-medium">
                {authMode}
              </span>
            </div>
            )}
          </div>
        </div>

        {/* Group badges */}
        {groups.length > 0 && (
          <div className="flex flex-wrap gap-1 mt-2">
            {groups.slice(0, 5).map((g) => (
              <span
                key={g}
                // A block, so truncate ends in an ellipsis: text in a flex box is cut without one.
                className="inline-block max-w-full truncate rounded-md bg-surface-inset px-1.5 py-0.5 font-mono text-xs text-content-secondary"
                title={g}
              >
                {g}
              </span>
            ))}
            {groups.length > 5 && (
              <span className="text-xs text-content-tertiary px-1">
                {t("userMenu.moreGroups", { value: groups.length - 5 })}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Menu items */}
      <div className="py-1">
        <MenuItem
          icon={Keyboard}
          label={t("common.keyboardShortcuts")}
          hint="?"
          onClick={handleShortcuts}
        />
        <MenuItem
          icon={theme === "dark" ? Moon : theme === "light" ? Sun : Monitor}
          label={theme === "dark" ? t("userMenu.themeDark") : theme === "light" ? t("userMenu.themeLight") : t("userMenu.themeSystem")}
          onClick={handleThemeToggle}
        />
        <MenuItem
          icon={Settings}
          label={t("common.settings")}
          onClick={() => { void navigate("/settings"); onClose(); }}
        />
        <MenuItem
          icon={RotateCcw}
          label={t("userMenu.restartTour")}
          onClick={() => { window.dispatchEvent(new CustomEvent("kubeglass:restart-tour")); onClose(); }}
        />
        <MenuItem
          icon={UserCheck}
          label={impersonation ? t("userMenu.actingAs", { user: impersonation.user }) : t("userMenu.actAs")}
          // The banner opens the dialog, as for the palette's command: this menu renders nothing once closed.
          onClick={() => { window.dispatchEvent(new Event(OPEN_IMPERSONATE_EVENT)); onClose(); }}
        />
        {impersonation && (
          <MenuItem
            icon={UserCheck}
            label={t("impersonation.stop")}
            destructive
            onClick={() => { stopImpersonating(); onClose(); }}
          />
        )}
      </div>

      {/* About section */}
      <div className="border-t border-border py-1">
        {update?.latest && (
          <MenuItem
            icon={ArrowUpCircle}
            label={t("updates.menu", { latest: update.latest })}
            accent
            onClick={() => { openUpdateDialog(); onClose(); }}
          />
        )}
        <a
          href={GITHUB_URL}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(
            "flex items-center gap-3 px-4 py-2 text-xs text-content-secondary",
            "hover:bg-surface-inset hover:text-content transition-colors cursor-pointer",
          )}
          role="menuitem"
        >
          <ExternalLink className="w-4 h-4 shrink-0" />
          <span className="flex-1">{t("userMenu.version", { APP_VERSION })}</span>
          <span className="text-xs text-content-tertiary">{t("userMenu.github")}</span>
        </a>
      </div>

      {(ownSignIn || logoutUrl) && (
        <div className="border-t border-border py-1">
          <MenuItem icon={LogOut} label={t("userMenu.signOut")} destructive onClick={handleSignOut} />
        </div>
      )}
    </div>
  );
});


interface MenuItemProps {
  icon: React.ElementType;
  label: string;
  hint?: string;
  disabled?: boolean;
  destructive?: boolean;
  /** Draws the eye, as for a newer release. */
  accent?: boolean;
  onClick: () => void;
}

function MenuItem({ icon: Icon, label, hint, disabled, destructive, accent, onClick }: MenuItemProps) {
  return (
    <button
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "w-full flex items-center gap-3 px-4 py-2 text-xs text-left transition-colors cursor-pointer",
        disabled && "opacity-40 cursor-not-allowed",
        destructive
          ? "text-status-error hover:bg-status-error-muted"
          : accent
            ? "font-medium text-accent hover:bg-surface-inset"
            : "text-content-secondary hover:bg-surface-inset hover:text-content",
      )}
    >
      <Icon className="w-4 h-4 shrink-0" />
      <span className="flex-1">{label}</span>
      {hint && (
        <kbd className="text-xs font-medium text-content-tertiary">{hint}</kbd>
      )}
    </button>
  );
}
