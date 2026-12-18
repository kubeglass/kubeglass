// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Edits a Secret's or a ConfigMap's values decoded, one row per key: change
 * a value, add, remove or rename a key, or replace a value from a file.
 * Apply sends the object through the YAML tab's path (PUT …/yaml): a dry
 * run first, which the API server validates, then a confirmation listing
 * the keys that change, a Secret's values masked until revealed, with the
 * production and GitOps notices.
 */
import { Download, EyeOff, FileUp, Plus, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { confirm } from "@/components/dialogs/ConfirmDialog";
import { kubeToast } from "@/components/notifications/Toast";
import { Button, Kbd } from "@/components/ui";
import { InlineError } from "@/components/ui/InlineError";
import { t } from "@/i18n";
import { apiClient, ApiError } from "@/lib/api";
import type { GuardMeta } from "@/lib/change-guard";
import {
  type ConfigKind,
  type ConfigObject,
  type ConfigValue,
  decodeValue,
  diffRows,
  type KeyChange,
  type KeyProblem,
  keyProblems,
  LAST_APPLIED,
  lastAppliedWithRows,
  rowsOf,
  sameValue,
  valueBytes,
  type ValueMap,
  type ValueRow,
  valueSize,
  valuesOf,
  withRows,
} from "@/lib/config-values";
import { ariaKey, keyHere } from "@/lib/extension-keys";
import { saveBlob } from "@/lib/pod-download";
import { holdUnload } from "@/lib/unload-guard";
import { cn, formatBytes, isMac } from "@/lib/utils";
import { editConflictOf } from "@/lib/yaml-edit";

import { useLeaveGuard } from "./leaveGuard";

/** A row of the editor; a key that was there stays listed, crossed out, when removed. */
type EditorRow = ValueRow & { removed?: boolean };

const PROBLEM_TEXT: Record<KeyProblem, string> = {
  empty: "configValues.keyEmpty",
  invalid: "configValues.keyInvalid",
  dot: "configValues.keyDot",
  long: "configValues.keyLong",
  duplicate: "configValues.keyDuplicate",
};

const APPLY_KEY = "Mod-Enter";

/** A value as the change list shows it: text cut short, or its size. */
function ValuePreview({ value, masked }: { value: ConfigValue; masked: boolean }) {
  if (masked) return <span role="img" aria-label={t("configValues.hiddenValue")}>••••••••</span>;
  if (value.kind === "binary") return <span className="italic">{t("configValues.binary", { size: formatBytes(valueSize(value)) })}</span>;
  if (value.text === "") return <span className="italic">{t("configValues.emptyValue")}</span>;
  return <span className="whitespace-pre-wrap break-all">{value.text.length > 200 ? `${value.text.slice(0, 200)}…` : value.text}</span>;
}

/** The keys an apply changes, for the confirmation; a Secret's values are masked until revealed. */
export function ChangeList({ changes, secret }: { changes: readonly KeyChange[]; secret: boolean }) {
  const [revealed, setRevealed] = useState(!secret);
  const masked = !revealed;
  return (
    // As wide when the values show as when they are masked.
    <div className="w-80 max-w-full space-y-2">
      <p>{t("configValues.applyBody", { count: changes.length })}</p>
      <ul className="max-h-64 overflow-y-auto rounded-md border border-border bg-surface-inset text-xs">
        {changes.map((c) => (
          <li key={`${c.change}:${c.from ?? ""}:${c.key}`} className="space-y-0.5 border-b border-border/50 px-2.5 py-1.5 last:border-0">
            <p className="flex flex-wrap items-baseline gap-x-1.5">
              <span className={cn(
                "font-medium",
                c.change === "added" && "text-status-success",
                c.change === "removed" && "text-status-error",
                (c.change === "changed" || c.change === "renamed") && "text-status-warning",
              )}>
                {t(`configValues.change.${c.change}`)}
              </span>
              <code className="font-mono text-content">{c.key}</code>
              {c.from !== undefined && <span className="text-content-tertiary">{t("configValues.renamedFrom", { key: c.from })}</span>}
            </p>
            {c.change === "renamed" && c.before && c.after && sameValue(c.before, c.after) ? (
              <p className="text-content-tertiary">{t("configValues.sameValue")}</p>
            ) : (
              <p className="font-mono text-content-secondary">
                {c.before && c.change !== "added" && <span className={cn(c.after && "line-through decoration-content-tertiary")}><ValuePreview value={c.before} masked={masked} /></span>}
                {c.before && c.after && <><span aria-hidden="true"> → </span><span className="sr-only"> {t("configValues.changedTo")} </span></>}
                {c.after && <ValuePreview value={c.after} masked={masked} />}
              </p>
            )}
          </li>
        ))}
      </ul>
      {secret && (
        <button
          type="button"
          aria-pressed={revealed}
          onClick={() => setRevealed((r) => !r)}
          className="text-xs font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus rounded"
        >
          {revealed ? t("configValues.hideValues") : t("configValues.showValues")}
        </button>
      )}
    </div>
  );
}

function errorText(e: unknown): string {
  if (e instanceof ApiError) return e.serverMessage || e.message;
  return e instanceof Error ? e.message : String(e);
}

/**
 * The object to save: its values from rows, and for a Secret the values
 * in kubectl's last-applied copy too, so the old ones don't stay there.
 */
function toApply<T extends ConfigObject & { metadata: GuardMeta; stringData?: unknown }>(kind: ConfigKind, object: T, initial: ValueMap, rows: readonly ValueRow[]): T {
  const next = withRows(kind, object, rows);
  const annotations = object.metadata.annotations;
  const applied = kind === "secret" ? annotations?.[LAST_APPLIED] : undefined;
  const updated = applied ? lastAppliedWithRows(applied, initial, rows) : undefined;
  return updated === undefined ? next : { ...next, metadata: { ...next.metadata, annotations: { ...annotations, [LAST_APPLIED]: updated } } };
}

interface ConfigValuesEditorProps {
  kind: ConfigKind;
  /** The object as the server sent it, a Secret's values included (showValues). */
  object: ConfigObject & { metadata: GuardMeta & { resourceVersion?: string }; stringData?: unknown };
  /** The editor is done: saved, or canceled. */
  onDone: (saved: boolean) => void;
  /** Reads the object again, for a new editor on what is saved now (after a conflict). */
  onReload: () => Promise<void>;
}

export function ConfigValuesEditor({ kind, object, onDone, onReload }: ConfigValuesEditorProps) {
  const name = object.metadata.name ?? "";
  const namespace = object.metadata.namespace ?? "";
  const resource = kind === "secret" ? "secrets" : "configmaps";
  const yamlPath = `/api/v1/namespaces/${encodeURIComponent(namespace)}/${resource}/${encodeURIComponent(name)}/yaml`;
  const initial = useMemo(() => valuesOf(kind, object), [kind, object]);
  const [rows, setRows] = useState<EditorRow[]>(() => rowsOf(initial));
  // A Secret's values stay masked until shown, one at a time, as on the
  // Overview; keys added here have nothing to hide.
  const [hidden, setHidden] = useState<ReadonlySet<number>>(() => new Set(kind === "secret" ? rowsOf(initial).map((r) => r.id) : []));
  const setShown = (id: number, shown: boolean) => setHidden((prev) => {
    const next = new Set(prev);
    if (shown) next.delete(id);
    else next.add(id);
    return next;
  });
  const [error, setError] = useState<string | null>(null);
  // The same keys changed on the cluster after the editor opened: Reload offers what is saved now.
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [busy, setBusy] = useState(false);
  const nextId = useRef(rows.length + 1);
  const fileInput = useRef<HTMLInputElement>(null);
  const fileFor = useRef<number | null>(null);
  /**
   * Where the focus goes once the rows have drawn: "key:<id>", a row's
   * key, "restore:<id>", a removed row's Restore, or "add", Add key. As it
   * opens, the first key, or Add key when there is none.
   */
  const focusTarget = useRef<string | null>(rows[0] ? `key:${rows[0].id}` : "add");
  const addButton = useRef<HTMLButtonElement>(null);
  const headingId = useId();

  const live = useMemo(() => rows.filter((r) => !r.removed), [rows]);
  const problems = useMemo(() => keyProblems(live), [live]);
  const changes = useMemo(() => diffRows(initial, live), [initial, live]);
  const dirty = changes.length > 0;

  const update = useCallback((id: number, patch: Partial<EditorRow>) => {
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
    setError(null);
    setConflict(false);
  }, []);

  const addKey = () => {
    const id = nextId.current++;
    focusTarget.current = `key:${id}`;
    setRows((prev) => [...prev, { id, key: "", value: { kind: "text", text: "" } }]);
  };

  const remove = (row: EditorRow) => {
    // A key added here goes; one that was there stays listed, to restore.
    if (row.original === undefined) {
      setRows((prev) => prev.filter((r) => r.id !== row.id));
      addButton.current?.focus();
      return;
    }
    focusTarget.current = `restore:${row.id}`;
    update(row.id, { removed: true });
  };

  const restore = (id: number) => {
    focusTarget.current = `key:${id}`;
    update(id, { removed: false });
  };

  /** A ref that focuses its element when it is the one focusTarget names. */
  const takeFocus = (target: string) => (el: HTMLElement | null) => {
    if (el && focusTarget.current === target) {
      focusTarget.current = null;
      el.focus();
    }
  };

  const pickFile = (id: number) => {
    fileFor.current = id;
    fileInput.current?.click();
  };

  const onFile = async (file: File | undefined) => {
    const id = fileFor.current;
    if (!file || id === null) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    update(id, { value: decodeValue(bytes) });
  };

  const cancel = useCallback(async () => {
    if (busy) return;
    if (dirty) {
      const ok = await confirm({
        title: t("configValues.discardTitle"),
        description: t("configValues.discardBody", { name }),
        confirmLabel: t("configValues.discard"),
        cancelLabel: t("resourceDetail.keepEditing"),
        variant: "warning",
      });
      if (!ok) return;
    }
    onDone(false);
  }, [busy, dirty, name, onDone]);

  const apply = useCallback(async () => {
    if (busy || problems.size > 0) return;
    if (!dirty) {
      onDone(false);
      return;
    }
    setBusy(true);
    setError(null);
    setConflict(false);
    // JSON is YAML too, and needs no quoting rules for keys such as "yes".
    // With what the editor opened on as the base, only the values changed
    // here go, as a patch: a change to another key since doesn't matter.
    const body = { yaml: JSON.stringify(toApply(kind, object, initial, live)), base: JSON.stringify(object) };
    try {
      await apiClient.put(`${yamlPath}?dryRun=true`, body);
      const ok = await confirm({
        title: t("configValues.applyTitle", { name }),
        description: <ChangeList changes={changes} secret={kind === "secret"} />,
        confirmLabel: t("configValues.apply"),
        variant: changes.some((c) => c.change === "removed") ? "warning" : "default",
        guard: { objects: [{ metadata: object.metadata }] },
      });
      if (!ok) return;
      await apiClient.put(yamlPath, body);
      kubeToast.success(t("configValues.saved", { name }));
      onDone(true);
    } catch (e) {
      // The same keys changed on the cluster since the editor opened.
      const changed = editConflictOf(e);
      const moved = !!changed || (e instanceof ApiError && e.status === 409);
      setConflict(moved);
      setError(changed ? t("configValues.changedSince", { name, fields: changed.fields.join(", ") }) : moved ? t("configValues.changedSinceAny", { name }) : errorText(e));
    } finally {
      setBusy(false);
    }
  }, [busy, problems, dirty, kind, object, initial, live, yamlPath, changes, name, onDone]);

  // What is saved now, in a new editor; the changes made here go, so it asks first.
  const reload = async () => {
    if (reloading) return;
    if (dirty) {
      const ok = await confirm({
        title: t("configValues.reloadTitle"),
        description: t("configValues.reloadBody", { name }),
        confirmLabel: t("configValues.reload"),
        cancelLabel: t("resourceDetail.keepEditing"),
        variant: "warning",
      });
      if (!ok) return;
    }
    setReloading(true);
    try {
      await onReload();
    } finally {
      setReloading(false);
    }
  };

  // Closing the browser tab with changes not applied asks first, and so
  // does leaving the Overview tab or the page (the page asks, leaveGuard).
  useEffect(() => {
    if (!dirty) return;
    return holdUnload();
  }, [dirty]);
  useLeaveGuard(dirty ? {
    tab: "overview",
    ask: {
      title: t("configValues.discardTitle"),
      description: t("configValues.leaveBody", { name }),
      confirmLabel: t("configValues.discard"),
      cancelLabel: t("resourceDetail.keepEditing"),
    },
  } : null);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const enter = e.key === "Enter" && (e.metaKey || e.ctrlKey);
    // Mod-S as well, as in the YAML tab.
    const save = e.key === "s" && (isMac ? e.metaKey : e.ctrlKey);
    if ((enter || save) && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      void apply();
    } else if (e.key === "Escape") {
      // Before the page's Esc, which goes up to the list.
      e.preventDefault();
      e.stopPropagation();
      void cancel();
    }
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- keys pressed in the editor's fields: Mod-Enter applies, Esc cancels
    <section aria-labelledby={headingId} className="space-y-3" onKeyDown={onKeyDown}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="text-sm font-medium text-content">{t("configValues.editing")}</h3>
        <p className="hidden text-xs text-content-tertiary sm:block">
          {t("configValues.keysHint", { apply: keyHere(APPLY_KEY) })}
        </p>
      </div>

      <ul className="space-y-2">
        {rows.map((row) => {
          const problem = problems.get(row.id);
          const keyId = `${headingId}-key-${row.id}`;
          const errorId = `${keyId}-error`;
          if (row.removed) {
            return (
              <li key={row.id} className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-border px-3 py-2">
                <span className="min-w-0 truncate font-mono text-xs text-content-tertiary line-through">{row.original}</span>
                <span className="flex shrink-0 items-center gap-2 text-xs text-content-tertiary">
                  {t("configValues.removed")}
                  <Button ref={takeFocus(`restore:${row.id}`)} size="xs" variant="ghost" iconLeft={<RotateCcw className="size-3" />} onClick={() => restore(row.id)} aria-label={t("configValues.restore", { key: row.original ?? "" })}>
                    {t("configValues.restoreShort")}
                  </Button>
                </span>
              </li>
            );
          }
          const label = row.key || t("configValues.newKey");
          return (
            <li key={row.id} className="space-y-2 rounded-lg border border-border bg-surface-inset p-3">
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <label htmlFor={keyId} className="sr-only">{t("configValues.key")}</label>
                  <input
                    id={keyId}
                    ref={takeFocus(`key:${row.id}`)}
                    value={row.key}
                    onChange={(e) => update(row.id, { key: e.target.value })}
                    placeholder={t("configValues.keyPlaceholder")}
                    spellCheck={false}
                    autoComplete="off"
                    aria-invalid={problem ? true : undefined}
                    aria-describedby={problem ? errorId : undefined}
                    className={cn("kg-input h-7 w-full font-mono text-xs", problem && "border-status-error")}
                  />
                  {row.original !== undefined && row.original !== row.key && (
                    <p className="mt-1 text-xs text-content-tertiary">{t("configValues.wasKey", { key: row.original })}</p>
                  )}
                  {problem && <p id={errorId} className="mt-1 text-xs text-status-error">{t(PROBLEM_TEXT[problem])}</p>}
                </div>
                <Button size="sm" variant="ghost" className="px-1.5" onClick={() => pickFile(row.id)} aria-label={t("configValues.fromFile", { key: label })} title={t("configValues.fromFileShort")}>
                  <FileUp className="size-3.5" aria-hidden="true" />
                </Button>
                {row.value.kind === "text" && kind === "secret" && !hidden.has(row.id) && (
                  <Button size="sm" variant="ghost" className="px-1.5" onClick={() => setShown(row.id, false)} aria-label={t("configValues.hideValue", { key: label })} title={t("configValues.hideValueShort")}>
                    <EyeOff className="size-3.5" aria-hidden="true" />
                  </Button>
                )}
                {row.value.kind === "binary" && (
                  <Button size="sm" variant="ghost" className="px-1.5" onClick={() => saveBlob(new Blob([valueBytes(row.value) as BlobPart], { type: "application/octet-stream" }), row.key || "value")} aria-label={t("configValues.download", { key: label })} title={t("configValues.downloadShort")}>
                    <Download className="size-3.5" aria-hidden="true" />
                  </Button>
                )}
                <Button size="sm" variant="ghost" className="px-1.5 hover:text-status-error" onClick={() => remove(row)} aria-label={t("configValues.remove", { key: label })} title={t("configValues.removeShort")}>
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
              {row.value.kind === "text" && hidden.has(row.id) ? (
                <button
                  type="button"
                  onClick={() => {
                    focusTarget.current = `value:${row.id}`;
                    setShown(row.id, true);
                  }}
                  aria-label={t("configValues.showValue", { key: label })}
                  className="kg-input flex min-h-8 w-full items-center py-1.5 text-left font-mono text-xs text-content-tertiary"
                >
                  <span aria-hidden="true">••••••••</span>
                  <span className="ml-auto font-sans text-content-tertiary">{t("configValues.showValueShort")}</span>
                </button>
              ) : row.value.kind === "text" ? (
                <textarea
                  ref={takeFocus(`value:${row.id}`)}
                  value={row.value.text}
                  onChange={(e) => update(row.id, { value: { kind: "text", text: e.target.value, crlf: row.value.kind === "text" && row.value.crlf } })}
                  aria-label={t("configValues.valueOf", { key: label })}
                  spellCheck={false}
                  autoComplete="off"
                  rows={Math.min(12, Math.max(1, row.value.text.split("\n").length))}
                  className="kg-input block min-h-8 w-full resize-y py-1.5 font-mono text-xs leading-relaxed field-sizing-content max-h-96"
                />
              ) : (
                <p className="rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs text-content-secondary">
                  {t("configValues.binaryHint", { size: formatBytes(valueSize(row.value)) })}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {rows.length === 0 && <p className="text-xs text-content-tertiary">{t("configOverview.noDataEntries")}</p>}

      <input
        ref={fileInput}
        type="file"
        hidden
        tabIndex={-1}
        onChange={(e) => {
          void onFile(e.target.files?.[0]);
          e.target.value = "";
        }}
      />

      {error && (
        <InlineError
          message={error}
          compact
          detail={conflict ? (
            <Button size="xs" className="mt-1.5" iconLeft={<RefreshCw className="size-3" />} loading={reloading} onClick={() => void reload()}>
              {t("configValues.reload")}
            </Button>
          ) : undefined}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          ref={(el) => {
            addButton.current = el;
            takeFocus("add")(el);
          }}
          size="sm"
          iconLeft={<Plus className="size-3.5" />}
          onClick={addKey}
        >
          {t("configValues.addKey")}
        </Button>
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => void cancel()} disabled={busy}>{t("common.cancel")}</Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => void apply()}
            loading={busy}
            disabled={problems.size > 0}
            aria-keyshortcuts={ariaKey(APPLY_KEY, isMac)}
          >
            {t("configValues.apply")}
            <Kbd className="hidden border-transparent bg-transparent text-current opacity-80 sm:inline-flex">{keyHere(APPLY_KEY)}</Kbd>
          </Button>
        </div>
      </div>
    </section>
  );
}
