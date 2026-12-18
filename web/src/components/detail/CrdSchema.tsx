// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A CRD version's schema as a tree of fields, as kubectl explain reads
 * them: name, type, whether it is required, its description, allowed
 * values, default and constraints. A search finds fields by name, path,
 * description or allowed value and shows them with the fields above them.
 */
import { ChevronRight, ListTree } from "lucide-react";
import { Fragment, memo, type ReactNode, useDeferredValue, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui";
import { SearchInput } from "@/components/ui/SearchInput";
import { t } from "@/i18n";
import { flattenSchema, type JsonSchema, type SchemaField, searchSchema, visibleFields } from "@/lib/crd";
import { cn } from "@/lib/utils";

/** Rows drawn before "Show all"; a big CRD has thousands of fields. */
const FIRST_ROWS = 300;

/** Descriptions longer than this, or of several lines, are cut to two lines until opened. */
const LONG_DESCRIPTION = 120;

/** Indent per level, in rem, kept to a few levels so deep fields stay readable on a phone. */
const indent = (depth: number) => `${Math.min(depth, 8) * 0.875}rem`;

/** The text with each occurrence of the query marked. */
function marked(text: string, query: string): ReactNode {
  const q = query.trim().toLowerCase();
  if (!q) return text;
  const parts: ReactNode[] = [];
  const lower = text.toLowerCase();
  let at = 0;
  for (let i = lower.indexOf(q); i >= 0; i = lower.indexOf(q, at)) {
    if (i > at) parts.push(text.slice(at, i));
    parts.push(<mark key={i} className="rounded-sm bg-accent-muted text-content">{text.slice(i, i + q.length)}</mark>);
    at = i + q.length;
  }
  parts.push(text.slice(at));
  return parts;
}

const FieldRow = memo(function FieldRow({ field, open, canToggle, onToggle, query }: {
  field: SchemaField;
  open: boolean;
  canToggle: boolean;
  onToggle: (path: string) => void;
  query: string;
}) {
  const [full, setFull] = useState(false);
  // "More" only for a description the two lines cut short.
  const [cut, setCut] = useState(false);
  const descRef = useRef<HTMLParagraphElement>(null);
  const long = (field.description?.length ?? 0) > LONG_DESCRIPTION || !!field.description?.includes("\n");
  useLayoutEffect(() => {
    const el = descRef.current;
    if (el && long && !full) setCut(el.scrollHeight > el.clientHeight + 1);
  }, [long, full, field.description]);
  return (
    <li className="border-b border-border/60 py-1.5 last:border-0" style={{ paddingLeft: indent(field.depth) }}>
      <div className="flex min-w-0 items-start gap-1">
        {field.hasChildren && canToggle ? (
          <button
            type="button"
            onClick={() => onToggle(field.path)}
            aria-expanded={open}
            aria-label={t(open ? "crdOverview.schema.collapse" : "crdOverview.schema.expand", { field: field.path })}
            className="mt-px shrink-0 rounded p-0.5 text-content-tertiary hover:bg-surface-inset hover:text-content focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
          >
            <ChevronRight className={cn("size-3.5 transition-transform motion-reduce:transition-none", open && "rotate-90")} aria-hidden />
          </button>
        ) : (
          <span className="w-4.5 shrink-0" aria-hidden>
            {field.hasChildren && <ChevronRight className="mt-0.5 size-3.5 rotate-90 text-content-tertiary" />}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="break-all font-mono text-xs text-content" title={field.path}>{marked(field.name, query)}</span>
            <span className="font-mono text-xs text-content-tertiary">{field.type}</span>
            {field.required && <span className="rounded border border-status-warning/30 px-1 text-xs text-status-warning">{t("crdOverview.schema.required")}</span>}
          </p>
          {field.description && (
            <p ref={descRef} className={cn("whitespace-pre-line break-words text-xs text-content-secondary", long && !full && "line-clamp-2")}>
              {marked(field.description, query)}
            </p>
          )}
          {long && (cut || full) && (
            <button type="button" onClick={() => setFull((f) => !f)} aria-expanded={full} className="text-xs text-content-link hover:underline">
              {full ? t("common.showLess") : t("crdOverview.schema.more")}
            </button>
          )}
          {(field.enum || field.default !== undefined || field.notes.length > 0) && (
            <p className="mt-0.5 flex flex-wrap gap-1">
              {field.enum && (
                <span className="text-xs text-content-tertiary">
                  {t("crdOverview.schema.oneOf")}{" "}
                  {field.enum.map((v, i) => (
                    <Fragment key={v}>
                      {i > 0 && " "}
                      <code className="rounded bg-surface-inset px-1 font-mono text-content-secondary">{marked(v, query)}</code>
                    </Fragment>
                  ))}
                </span>
              )}
              {field.default !== undefined && (
                <span className="text-xs text-content-tertiary">
                  {t("crdOverview.schema.default")} <code className="rounded bg-surface-inset px-1 font-mono text-content-secondary">{field.default}</code>
                </span>
              )}
              {field.notes.map((n) => <code key={n} className="break-all rounded bg-surface-inset px-1 font-mono text-xs text-content-tertiary">{n}</code>)}
            </p>
          )}
        </div>
      </div>
    </li>
  );
});

export const CrdSchema = memo(function CrdSchema({ schema, kind, versionPicker }: {
  schema: JsonSchema | undefined;
  /** The CRD's kind, for the search box's label. */
  kind: string;
  /** The version switch, when the CRD has more than one. */
  versionPicker?: ReactNode;
}) {
  const id = useId();
  const fields = useMemo(() => flattenSchema(schema), [schema]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(["spec"]));
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const searching = deferred.trim() !== "";
  const search = useMemo(() => (searching ? searchSchema(fields, deferred) : undefined), [fields, deferred, searching]);
  const shown = useMemo(() => visibleFields(fields, open, search), [fields, open, search]);
  const [all, setAll] = useState(false);
  const rows = all ? shown : shown.slice(0, FIRST_ROWS);

  const toggle = (path: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(path)) next.delete(path); else next.add(path);
    return next;
  });
  const parents = useMemo(() => fields.filter((f) => f.hasChildren).map((f) => f.path), [fields]);
  const allOpen = parents.length > 0 && parents.every((p) => open.has(p));

  return (
    <section className="kg-card-flat space-y-3 p-4" aria-labelledby={id}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={id} className="kg-section-title">
          <ListTree aria-hidden="true" />
          {t("crdOverview.schema.title")}
        </h2>
        {versionPicker}
      </div>
      {fields.length === 0 ? (
        <p className="text-xs text-content-tertiary">{t("crdOverview.schema.none")}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput
              value={query}
              onChange={setQuery}
              placeholder={t("crdOverview.schema.search")}
              aria-label={t("crdOverview.schema.searchLabel", { kind })}
              isPending={query !== deferred}
              wrapperClassName="min-w-0 flex-1 basis-48"
            />
            {!searching && (
              <Button size="sm" onClick={() => setOpen(allOpen ? new Set() : new Set(parents))}>
                {allOpen ? t("crdOverview.schema.collapseAll") : t("crdOverview.schema.expandAll")}
              </Button>
            )}
          </div>
          <p className="text-xs text-content-tertiary" role="status">
            {searching
              ? t("crdOverview.schema.found", { count: search?.matches.size ?? 0 })
              : t("crdOverview.schema.count", { count: fields.length })}
          </p>
          {rows.length > 0 && (
            <ul aria-label={t("crdOverview.schema.fields", { kind })}>
              {rows.map((f) => {
                // While searching, the fields above a match stay open; a match opens on request.
                const kept = !!search && search.keep.has(f.path) && !search.matches.has(f.path);
                return (
                  <FieldRow
                    key={f.path}
                    field={f}
                    open={kept || open.has(f.path)}
                    canToggle={!kept}
                    onToggle={toggle}
                    query={searching ? deferred : ""}
                  />
                );
              })}
            </ul>
          )}
          {shown.length > rows.length && (
            <Button size="sm" onClick={() => setAll(true)}>{t("crdOverview.schema.showAll", { count: shown.length })}</Button>
          )}
        </>
      )}
    </section>
  );
});
