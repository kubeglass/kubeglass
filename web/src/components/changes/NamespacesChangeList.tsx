// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The last changes in a page's namespaces (an application's, a project's),
 * newest first, in its panel: while they load, when some or all of them
 * couldn't be loaded, and what KubeGlass doesn't record or couldn't read
 * there, as the Timeline says it.
 */
import { memo } from "react";

import { ChangeRow } from "@/components/changes/ChangeRow";
import { ListErrorPanel, StaleNotice } from "@/components/data-list/states";
import { changeKey, type NamespacesChanges } from "@/hooks/cluster/useNamespacesData";
import type { ChangeEntry } from "@/hooks/observability/useChanges";
import { t } from "@/i18n";
import { namespacesChangesText } from "@/lib/change-history";
import { kindsText } from "@/lib/kinds-text";

export const NamespacesChangeList = memo(function NamespacesChangeList({ list, changes, read, shown, showNamespace = false }: {
  /** The changes to list, of those in changes. */
  list: readonly ChangeEntry[];
  changes: NamespacesChanges;
  /** What an empty list says once the cluster's records were read and held nothing. */
  read: string;
  /** How many of them it shows. */
  shown: number;
  /** Say each change's namespace. */
  showNamespace?: boolean;
}) {
  if (changes.error) return <ListErrorPanel compact title={t("overview.changesError")} error={{ error: changes.error, onRetry: changes.refetch }} />;
  if (changes.isLoading && list.length === 0) {
    return (
      <div role="status" aria-label={t("listState.loading")} className="space-y-2 px-4 py-3">
        {[0, 1].map((i) => <div key={i} aria-hidden className="h-7 kg-skeleton" />)}
      </div>
    );
  }
  const { empty, notes } = namespacesChangesText(changes, read, list.length);
  return (
    <>
      {changes.failed.length > 0 && (
        <StaleNotice title={t("changes.couldNotLoadIn", { namespaces: kindsText(changes.failed, 3) })} error={{ error: changes.failedError, onRetry: changes.refetch }} />
      )}
      {list.length === 0 ? (
        <p className="px-4 py-4 text-xs text-content-tertiary">{empty}</p>
      ) : (
        <ul className="divide-y divide-border/60">
          {list.slice(0, shown).map((c) => (
            <li key={changeKey(c)} className="space-y-0.5 px-4 py-2">
              <ChangeRow change={c} showNamespace={showNamespace} />
            </li>
          ))}
        </ul>
      )}
      {notes.map((note) => <p key={note} className="border-t border-border px-4 py-2 text-xs text-content-tertiary">{note}</p>)}
    </>
  );
});
