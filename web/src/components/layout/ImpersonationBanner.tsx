// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Persistent warning banner shown when the user is impersonating another
 * identity ("Act As"). Displays prominently at the top of the viewport so
 * the admin never forgets they are viewing the cluster through someone
 * else's RBAC lens.
 */
import {
  ShieldAlert,
  UserCheck,
  Users,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useState,
} from "react";

import { Button } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import { useOnClusterSwitch } from "@/hooks/cluster/useOnClusterSwitch";
import { t, Trans } from "@/i18n";
import { OPEN_IMPERSONATE_EVENT } from "@/lib/app-events";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
// Banner

export const ImpersonationBanner = memo(function ImpersonationBanner() {
  const impersonation = useAppStore((s) => s.impersonation);
  const stopImpersonating = useAppStore((s) => s.stopImpersonating);
  const [dialogOpen, setDialogOpen] = useState(false);
  useEffect(() => {
    const open = () => setDialogOpen(true);
    window.addEventListener(OPEN_IMPERSONATE_EVENT, open);
    return () => window.removeEventListener(OPEN_IMPERSONATE_EVENT, open);
  }, []);

  if (!impersonation && !dialogOpen) return null;

  return (
    <>
      {impersonation && (
        <div
          role="status"
          aria-live="polite"
          className={cn(
            "shrink-0 flex items-center gap-3 px-4 py-1.5",
            "bg-accent-amber/15 border-b border-accent-amber/30",
            "text-accent-amber text-xs font-medium",
          )}
        >
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span className="min-w-0">
            {t("impersonation.active")}{" "}
            <strong className="font-semibold">{impersonation.user}</strong>
            {impersonation.groups.length > 0 && (
              <span className="text-accent-amber/70">
                {" "}({impersonation.groups.join(", ")})
              </span>
            )}
            {/* The cluster switcher, Other clusters and Clusters check the rest as the user (internal/api everyClusterClients). */}
            <span className="font-normal"><span aria-hidden="true"> · </span>{t("impersonation.othersAsYou")}</span>
          </span>

          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={() => setDialogOpen(true)}
              className={cn(
                "rounded-md px-2 py-0.5 text-xs font-medium transition-colors",
                "bg-accent-amber/20 hover:bg-accent-amber/30 text-accent-amber",
              )}
            >
              {t("impersonation.change")}
            </button>
            <button
              type="button"
              onClick={stopImpersonating}
              className={cn(
                "rounded-md px-2 py-0.5 text-xs font-medium transition-colors",
                "bg-accent-amber/20 hover:bg-accent-amber/30 text-accent-amber",
              )}
            >
              {t("impersonation.stop")}
            </button>
          </div>
        </div>
      )}

      {dialogOpen && (
        <ImpersonateDialog onClose={() => setDialogOpen(false)} />
      )}
    </>
  );
});

// Dialog

/** ui/Dialog's: the focus stays in it and goes back to what opened it (the user menu's button), and Esc closes it. */
export const ImpersonateDialog = memo(function ImpersonateDialog({
  onClose,
}: {
  onClose: () => void;
}) {
  const startImpersonating = useAppStore((s) => s.startImpersonating);
  const current = useAppStore((s) => s.impersonation);
  const formId = useId();
  // Acting as someone is the cluster's it was asked on: it closes when the tab switches.
  useOnClusterSwitch(true, onClose);

  const [user, setUser] = useState(current?.user ?? "");
  const [groupsText, setGroupsText] = useState(
    current?.groups.join(", ") ?? "",
  );

  const handleSubmit = useCallback(
    (e: React.SubmitEvent<HTMLFormElement>) => {
      e.preventDefault();
      const trimmedUser = user.trim();
      if (!trimmedUser) return;
      const groups = groupsText
        .split(",")
        .map((g) => g.trim())
        .filter(Boolean);
      startImpersonating(trimmedUser, groups);
      onClose();
    },
    [user, groupsText, startImpersonating, onClose],
  );

  return (
    <Dialog open onClose={onClose} title={t("impersonation.dialogTitle")}>
      <form id={formId} onSubmit={handleSubmit} className="space-y-4">
        <p className="text-xs text-content-secondary leading-relaxed">
          <Trans
            k="impersonation.dialogHelp"
            tags={{ code: (c) => <code className="font-mono bg-surface-inset px-1 py-0.5 rounded">{c}</code> }}
          />
        </p>

        {/* User; the dialog starts on it. */}
        <div>
          <label
            htmlFor="impersonate-user"
            className="block text-xs font-medium text-content-secondary mb-1"
          >
            <UserCheck className="inline h-3.5 w-3.5 mr-1 -mt-0.5" aria-hidden="true" />
            {t("impersonation.user")}
          </label>
          <input
            id="impersonate-user"
            type="text"
            value={user}
            onChange={(e) => setUser(e.target.value)}
            placeholder={t("impersonation.userPlaceholder")}
            className="kg-input w-full text-sm"
            autoComplete="off"
            spellCheck={false}
          />
        </div>

        {/* Groups */}
        <div>
          <label
            htmlFor="impersonate-groups"
            className="block text-xs font-medium text-content-secondary mb-1"
          >
            <Users className="inline h-3.5 w-3.5 mr-1 -mt-0.5" aria-hidden="true" />
            {t("impersonation.groups")} <span className="text-content-tertiary">{t("impersonation.groupsHint")}</span>
          </label>
          <input
            id="impersonate-groups"
            type="text"
            value={groupsText}
            onChange={(e) => setGroupsText(e.target.value)}
            placeholder={t("impersonation.groupsPlaceholder")}
            className="kg-input w-full text-sm"
            autoComplete="off"
            spellCheck={false}
          />
        </div>
      </form>

      <Dialog.Footer>
        <Button type="button" onClick={onClose} variant="ghost">
          {t("common.cancel")}
        </Button>
        <Button type="submit" form={formId} disabled={!user.trim()} variant="primary">
          {t("impersonation.start")}
        </Button>
      </Dialog.Footer>
    </Dialog>
  );
});
