// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What the API server said of a dry run's objects: all accepted, the ones
 * it refused with its message, or why they weren't checked. Fields other
 * field managers own are named, with a way to take them over where the
 * action can.
 */
import { AlertCircle, CheckCircle2, Info } from "lucide-react";

import { Button } from "@/components/ui";
import { t } from "@/i18n";

import type { HelmRunResult } from "./operations";

export function DryRunVerdict({ check, accepted, namespace, action, onTakeOver }: {
  check: HelmRunResult["check"];
  /** The sentence for a dry run the cluster accepted. */
  accepted: string;
  namespace: string;
  action: "install" | "upgrade";
  /** Takes over the fields other field managers own and checks again (an upgrade's forceConflicts). */
  onTakeOver?: () => void;
}) {
  const problems = check?.problems ?? [];
  const conflicts = problems.some((p) => p.conflicts?.length);
  if (problems.length > 0) {
    return (
      <div role="alert" className="rounded-lg border border-status-error/30 bg-status-error-muted px-3 py-2 text-xs">
        <p className="flex items-center gap-2 font-medium text-status-error">
          <AlertCircle className="size-3.5 shrink-0" aria-hidden />
          {t(`helmDryRun.refused.${action}`, { count: problems.length })}
        </p>
        <ul className="mt-1.5 space-y-1">
          {problems.map((p) => (
            <li key={`${p.kind}/${p.namespace ?? ""}/${p.name}`} className="break-words text-content">
              <span className="font-medium">{p.kind} {p.name}</span>:{" "}
              {p.conflicts?.length ? (
                <>
                  {t("helmDryRun.conflicts")}
                  <ul className="ml-4 list-disc">
                    {/* A field two managers own is a conflict with each. */}
                    {p.conflicts.map((c) => (
                      <li key={`${c.field}\u0000${c.manager ?? ""}`}>{c.manager ? t("helmDryRun.ownedBy", { field: c.field, manager: c.manager }) : t("helmDryRun.ownedByAnother", { field: c.field })}</li>
                    ))}
                  </ul>
                </>
              ) : (
                <span className="font-mono">{p.message}</span>
              )}
            </li>
          ))}
        </ul>
        {conflicts && onTakeOver && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <p className="min-w-0 flex-1 text-content">{t("helmDryRun.takeOverHint")}</p>
            <Button size="xs" onClick={onTakeOver}>{t("helmDryRun.takeOver")}</Button>
          </div>
        )}
      </div>
    );
  }
  if (check?.skipped) {
    return (
      <p className="flex items-start gap-2 text-xs text-content" role="status">
        <Info className="mt-0.5 size-3.5 shrink-0 text-status-info" aria-hidden />
        {check.skipped === "namespace"
          ? t("helmDryRun.notCheckedNamespace", { namespace })
          : check.skipped === "time"
            ? t("helmDryRun.notCheckedTime")
            : t("helmDryRun.notChecked", { error: check.unchecked ?? "" })}
      </p>
    );
  }
  return (
    <p className="flex items-start gap-2 text-xs text-content" role="status">
      <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-status-success" aria-hidden />
      {accepted}
    </p>
  );
}
