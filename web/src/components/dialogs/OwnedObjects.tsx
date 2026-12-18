// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** What a delete takes with it, in the delete dialog: "2 ReplicaSets, 3 pods" and their names. */
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { memo } from "react";

import { t } from "@/i18n";
import { findDependents, type OwnerTarget } from "@/lib/dependents";

import type { Cascade } from "./ConfirmDialog";

/** Names shown per kind before "and N more". */
const SHOWN = 4;

export const OwnedObjects = memo(function OwnedObjects({ owner, cascade }: { owner: OwnerTarget; cascade: Cascade }) {
  const { data, isPending, isError } = useQuery({
    queryKey: ["dependents", owner.cluster ?? "", owner.group, owner.kind, owner.namespace, owner.uid],
    queryFn: ({ signal }) => findDependents(owner, signal),
    staleTime: 10_000,
    retry: false,
  });
  // Without access to the lists there is nothing to say; the cascade hint still does.
  if (isError) return null;
  if (isPending) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-content-tertiary" role="status">
        <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
        {t("deleteOptions.lookingForOwned")}
      </p>
    );
  }
  if (data.length === 0) return <p className="text-xs text-content-tertiary">{t("deleteOptions.ownsNothing")}</p>;
  const kept = cascade === "Orphan";
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium text-content">{kept ? t("deleteOptions.ownedKept") : t("deleteOptions.ownedGo")}</p>
      <ul className="space-y-1 text-xs">
        {data.map((d) => (
          <li key={d.kind} className="min-w-0">
            <span className={kept ? "text-content-secondary" : "text-status-error"}>{t(`deleteOptions.owned.${d.kind}`, { count: d.names.length })}</span>
            <span className="break-all font-mono text-content-tertiary">
              {": "}{d.names.slice(0, SHOWN).join(", ")}
              {d.names.length > SHOWN && ` ${t("deleteOptions.andMore", { count: d.names.length - SHOWN })}`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
});
