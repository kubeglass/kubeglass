// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** How one change shows: its action, who made it, and the fields it touched. */
import { memo } from "react";

import type { ChangeEntry } from "@/hooks/observability/useChanges";
import { t } from "@/i18n";
import { actionLabel, fieldText, noFieldsText } from "@/lib/change-text";
import { cn } from "@/lib/utils";

const ACTION_STYLE: Record<ChangeEntry["action"], string> = {
  created: "bg-status-success-muted text-status-success",
  updated: "bg-status-info-muted text-status-info",
  deleted: "bg-status-error-muted text-status-error",
};

/** "Created", "Changed" or "Deleted"; for a Helm release "Installed", "Upgraded", "Rolled back" or "Uninstalled". */
export const ActionPill = memo(function ActionPill({ action, kind = "", rollbackTo }: { action: ChangeEntry["action"]; kind?: string; rollbackTo?: number }) {
  return <span className={cn("kg-badge text-xs", ACTION_STYLE[action])}>{actionLabel({ action, kind, rollbackTo })}</span>;
});

/** "by alice with kubeglass", "by kubectl-edit", or nothing when neither is known. */
export function byText(c: ChangeEntry): string {
  if (c.user) return c.manager ? t("changes.byUserWith", { user: c.user, manager: c.manager }) : t("changes.byUser", { user: c.user });
  return c.manager ? t("changes.by", { manager: c.manager }) : "";
}

export const ChangeFields = memo(function ChangeFields({ change, reverse = false }: {
  change: ChangeEntry;
  /** Show what undoing the change puts back: each field from its new value to its old. */
  reverse?: boolean;
}) {
  const fields = change.fields ?? [];
  if (fields.length === 0) return <p className="text-xs text-content-tertiary">{noFieldsText(change)}</p>;
  return (
    <table className="w-full text-xs">
      <tbody>
        {fields.map((f) => {
          const ft = fieldText(reverse ? { path: f.path, old: f.new, new: f.old } : f, change.kind);
          return (
            <tr key={f.path} className="align-top">
              <td className="w-1/3 py-1 pr-4 text-content-secondary" title={f.path}>{ft.label}</td>
              <td className="py-1 font-mono text-content">
                {ft.hidden ? (
                  <span className="font-sans text-content-tertiary">{t("changes.valueNotKept")}</span>
                ) : (
                  <>
                    {ft.from ? <span className="whitespace-pre-wrap break-all text-status-error line-through decoration-status-error/40">{ft.from}</span> : <span className="font-sans text-content-tertiary">{t("changes.none")}</span>}
                    <span className="px-2 text-content-tertiary" aria-hidden="true">→</span>
                    <span className="sr-only">{t("changes.to")}</span>
                    {ft.to ? <span className="whitespace-pre-wrap break-all text-status-success">{ft.to}</span> : <span className="font-sans text-content-tertiary">{t("changes.removed")}</span>}
                  </>
                )}
              </td>
            </tr>
          );
        })}
        {change.truncated && (
          <tr><td colSpan={2} className="py-1 text-content-tertiary">{t("changes.truncated")}</td></tr>
        )}
      </tbody>
    </table>
  );
});
