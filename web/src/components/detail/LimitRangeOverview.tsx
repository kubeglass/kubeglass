// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A LimitRange's Overview: its rules as one table per type (containers,
 * pods, volume claims), a row per resource with its min, max, defaults and
 * limit-to-request ratio. A narrow card shows each resource as a short
 * list instead, so nothing scrolls sideways.
 */
import { Ruler } from "lucide-react";
import { Fragment, memo, useId, useMemo } from "react";

import { hasMessage, t } from "@/i18n";
import { LIMIT_FIELDS, type LimitRangeLike, limitTables } from "@/lib/quota";

const Empty = () => <span className="text-content-tertiary">–</span>;

export const LimitRangeOverview = memo(function LimitRangeOverview({ data }: { data: LimitRangeLike }) {
  const id = useId();
  const tables = useMemo(() => limitTables(data), [data]);

  return (
    <section className="@container kg-card-flat space-y-4 p-4" aria-labelledby={id}>
      <h2 id={id} className="kg-section-title">
        <Ruler aria-hidden="true" />
        {t("limitRangeOverview.title")}
      </h2>
      {tables.length === 0 && <p className="text-xs text-content-tertiary">{t("limitRangeOverview.empty")}</p>}
      {tables.map(({ type, rows }) => {
        const typeKey = `limitRangeOverview.type.${type}`;
        const hintKey = `limitRangeOverview.hint.${type}`;
        const caption = hasMessage(typeKey) ? t(typeKey) : type;
        return (
          <div key={type} className="space-y-2 border-t border-border pt-3 first-of-type:border-0 first-of-type:pt-0">
            <div>
              <h3 className="text-xs font-medium text-content">{caption}</h3>
              {hasMessage(hintKey) && <p className="text-xs text-content-tertiary">{t(hintKey)}</p>}
            </div>
            {/* Wide enough: a table. */}
            <table className="hidden w-full table-fixed text-xs @xl:table">
              <caption className="sr-only">{caption}</caption>
              <thead>
                <tr className="border-b border-border text-left text-content-tertiary">
                  <th scope="col" className="w-1/5 py-1.5 pr-3 font-medium">{t("limitRangeOverview.resource")}</th>
                  {LIMIT_FIELDS.map((f) => (
                    <th key={f} scope="col" className="py-1.5 pr-3 text-right font-medium last:pr-0">{t(`limitRangeOverview.field.${f}`)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.resource} className="border-b border-border/60 last:border-0">
                    <th scope="row" className="truncate py-1.5 pr-3 text-left font-mono font-normal text-content" title={r.resource}>{r.resource}</th>
                    {LIMIT_FIELDS.map((f) => (
                      <td key={f} className="py-1.5 pr-3 text-right font-mono tabular-nums text-content-secondary last:pr-0">{r.values[f] ?? <Empty />}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {/* Narrow: each resource as a short list. */}
            <ul className="space-y-2 @xl:hidden">
              {rows.map((r) => (
                <li key={r.resource} className="rounded-md border border-border px-3 py-2">
                  <p className="font-mono text-xs text-content">{r.resource}</p>
                  <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
                    {LIMIT_FIELDS.filter((f) => r.values[f] !== undefined).map((f) => (
                      <Fragment key={f}>
                        <dt className="text-content-tertiary">{t(`limitRangeOverview.field.${f}`)}</dt>
                        <dd className="text-right font-mono tabular-nums text-content-secondary">{r.values[f]}</dd>
                      </Fragment>
                    ))}
                  </dl>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </section>
  );
});
