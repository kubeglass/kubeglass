// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * One change in a short list (the Overview's, an application's, a
 * project's): the object, how long ago, and what changed in a line, with
 * where KubeGlass read it when it didn't see it happen.
 */
import { memo } from "react";
import { Link } from "react-router";

import { helmChangeHref } from "@/components/changes/change-href";
import { LiveAge } from "@/components/shared/AgeText";
import type { ChangeEntry } from "@/hooks/observability/useChanges";
import { useScopedHref } from "@/hooks/ui/useScopedHref";
import { t } from "@/i18n";
import { changeAge } from "@/lib/change-history";
import { changeSummary } from "@/lib/change-text";
import { formatDateTime } from "@/lib/date-format";
import { resourceDetailHref } from "@/lib/utils";

/** The most of an old or new value a row shows: about a line of the narrow card each. */
const VALUE_CHARS = 40;

export const ChangeRow = memo(function ChangeRow({ change: c, showNamespace = false }: {
  change: ChangeEntry;
  /** Say the namespace first, in a list across several. */
  showNamespace?: boolean;
}) {
  const source = c.source ? t(`changes.source.${c.source}`, { defaultValue: "" }) : "";
  const scoped = useScopedHref();
  return (
    <>
      <div className="flex items-baseline gap-2 text-xs">
        {c.action === "deleted" ? (
          <span className="min-w-0 flex-1 truncate font-mono text-content-secondary line-through">{c.kind}/{c.name}</span>
        ) : (
          <Link to={scoped(helmChangeHref(c) ?? resourceDetailHref(c.kind, c.namespace, c.name))} className="min-w-0 flex-1 truncate font-mono text-content hover:underline">{c.kind}/{c.name}</Link>
        )}
        {/* It ticks: a refetch that finds nothing new keeps the same change, so the row doesn't render again. */}
        <time dateTime={c.time} title={formatDateTime(c.time, { seconds: true })} className="shrink-0 text-content-tertiary"><LiveAge date={c.until ?? c.time}>{() => changeAge(c)}</LiveAge></time>
      </div>
      {/* Long values are cut in the middle, so two lines show the arrow and the new value; the whole change is on hover. */}
      <p className="line-clamp-2 text-xs text-content-secondary" title={changeSummary(c)}>
        {showNamespace && c.namespace && <><span className="font-mono text-content-tertiary">{c.namespace}</span> · </>}
        {changeSummary(c, VALUE_CHARS)}
        {source && <span className="text-content-tertiary"> · {source}</span>}
      </p>
    </>
  );
});
