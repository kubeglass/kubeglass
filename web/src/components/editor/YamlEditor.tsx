// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { AlertTriangle, Check, Copy, GitCompare, Info, Loader2, Lock, Save, ShieldCheck, X } from "lucide-react";
import type { editor as MonacoNs } from "monaco-editor";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { MonacoEditor } from "@/components/editor/lazyMonaco";
import { ErrorReason } from "@/components/shared/ErrorReason";
import { Button } from "@/components/ui";
import { useCopyToClipboard } from "@/hooks/ui/useCopyToClipboard";
import { t } from "@/i18n";
import { manifestMarkers } from "@/lib/manifest";
import { cn, isMac } from "@/lib/utils";
import { changedBeyondStatus, type EditConflict, yamlProblem } from "@/lib/yaml-edit";

import { HINT_PADDING, useEditorKeys } from "./editorKeys";
import { defineKubeglassThemes, useMonacoTheme, YAML_EDITOR_OPTIONS } from "./monacoThemes";
import { YamlDiff } from "./YamlDiff";
import { clearDraft, getDraft, setDraft } from "./yamlDrafts";

/** How long the typing pauses before onTextChange hears of the text. */
const TEXT_CHANGE_DELAY_MS = 250;

interface YamlEditorProps {
  value: string;
  originalValue?: string;
  readOnly?: boolean;
  onChange?: (value: string) => void;
  /**
   * Saves the edit; base is the YAML it started from, so only what changed
   * is sent. Resolves to true when it was saved, or to the conflict that
   * kept it from being saved. overwrite saves it anyway.
   */
  onApply?: (value: string, base: string, opts?: { overwrite?: boolean }) => Promise<ApplyResult> | ApplyResult;
  /**
   * Server-side dry run: the API server's error, or the object it would
   * store (with defaults and webhook changes) as YAML.
   */
  onDryRun?: (value: string, base: string) => Promise<DryRunOutcome>;
  /**
   * The edits moved onto the object as it is now, without saving them,
   * for when it changed on the cluster while they were made; undefined
   * when that failed (the caller says why).
   */
  onRebase?: (value: string, base: string) => Promise<EditConflict | undefined>;
  /** Puts the caret in the editor when it opens (e in a list: edit the YAML). */
  focusOnOpen?: boolean;
  /** Puts the caret in the editor each time it changes (e on the object's page). */
  focusRequest?: number;
  /** Shows this line in the middle with the caret on it, each time n changes (the outline's entries, a reference's chip). */
  revealRequest?: { line: number; n: number };
  /** The text in the editor, as it is now: the server's, a kept draft or the edits. */
  onTextChange?: (text: string) => void;
  /** Keeps edits not applied yet under this key, so they are still here when the editor opens again. */
  draftKey?: string;
  /** Whether there are edits not applied yet; false again when the editor closes. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Why the editor is read-only, said over it: an immutable ConfigMap's note. */
  readOnlyNote?: string;
}

/** What an Apply came to: saved or not, or a conflict to settle first. */
export type ApplyResult = boolean | { conflict: EditConflict };

export interface DryRunOutcome {
  error?: string;
  /** Kubernetes' own reason, when it gave one. */
  reason?: string;
  /** What the server would store, as YAML. */
  result?: string;
  /** The object changed the fields the edit changes since it was loaded. */
  conflict?: EditConflict;
}

/**
 * YAML editor with Kubernetes-aware validation, diff view, and dry-run support.
 * Built on Monaco Editor with live syntax checking and custom themes.
 */
export function YamlEditor({
  value,
  originalValue,
  readOnly = false,
  onChange,
  onApply,
  onDryRun,
  onRebase,
  focusOnOpen = false,
  focusRequest,
  revealRequest,
  onTextChange,
  draftKey,
  onDirtyChange,
  readOnlyNote,
}: YamlEditorProps) {
  const monacoTheme = useMonacoTheme();

  // base is the server version the edits started from. While there are no
  // edits the editor follows the server; with edits, a newer server version
  // is offered as a reload instead of replacing them. Edits kept from the
  // last time the editor was open come back with the version they started from.
  const [restored] = useState(() => (draftKey && !readOnly ? getDraft(draftKey) : undefined));
  const [base, setBase] = useState(restored?.base ?? value);
  const [currentValue, setCurrentValue] = useState(restored?.text ?? value);
  // The page's copy from before the edits were moved onto a newer version,
  // until the page reads that one: it is older than base, not newer.
  const [older, setOlder] = useState<string | null>(null);
  if (value !== base && value !== older && currentValue === base) {
    setBase(value);
    setCurrentValue(value);
  }
  // A status write while the edits are made is the controllers' business:
  // only a change an edit could collide with is worth saying.
  const changedOnServer = useMemo(() => value !== base && value !== older && changedBeyondStatus(base, value), [value, base, older]);
  // "edits": your edits against the version they started from; "server":
  // that version against what the server would store after a dry run;
  // "conflict": the version on the cluster now against your edits.
  const [diffMode, setDiffMode] = useState<"edits" | "server" | "conflict" | null>(null);
  const showDiff = diffMode !== null;
  const [serverResult, setServerResult] = useState<string | null>(null);
  const { copied, copy } = useCopyToClipboard(2000);
  const [applying, setApplying] = useState(false);
  const [validating, setValidating] = useState(false);
  const [rebasing, setRebasing] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<{ ok: boolean; message: string; reason?: string } | null>(null);
  // Fields the cluster and the edits both changed since the edits started.
  const [conflict, setConflict] = useState<EditConflict | null>(null);
  // After the edits were moved onto a new version: the fields left at its values.
  const [moved, setMoved] = useState<string[] | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<MonacoNs.IStandaloneCodeEditor | null>(null);
  // Esc in the editor moves on to Validate, else Apply, when they can run;
  // else to whatever follows the editor.
  const validateRef = useRef<HTMLButtonElement>(null);
  const applyRef = useRef<HTMLButtonElement>(null);
  const editorKeys = useEditorKeys(() => [validateRef.current, applyRef.current].find((b) => b && !b.disabled));

  const hasChanges = currentValue !== base;
  const dirty = hasChanges && !readOnly;
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  // e on the page: the caret goes to the editor, open or not. The diff
  // replaces the editor, which is made again when the diff closes.
  useEffect(() => {
    if (showDiff) editorRef.current = null;
    else if (focusRequest && !readOnly) editorRef.current?.focus();
  }, [focusRequest, readOnly, showDiff]);

  // A line asked for: in the middle, with the caret, as the diff's next change is.
  // Each request goes once: the editor made again when the diff closes stays
  // where it opens, unless a line was asked for while the diff was shown.
  const revealedRef = useRef<number | undefined>(undefined);
  const reveal = useCallback((editor: MonacoNs.IStandaloneCodeEditor, focus: boolean) => {
    if (!revealRequest || revealedRef.current === revealRequest.n) return;
    revealedRef.current = revealRequest.n;
    editor.revealLineInCenter(revealRequest.line);
    editor.setPosition({ lineNumber: revealRequest.line, column: 1 });
    if (focus) editor.focus();
  }, [revealRequest]);
  useEffect(() => {
    const editor = editorRef.current;
    if (!showDiff && editor) reveal(editor, true);
  }, [reveal, showDiff]);

  // The text, once the typing pauses: the page's outline and references
  // follow it without the page being drawn again at each key.
  useEffect(() => {
    if (!onTextChange) return;
    const id = setTimeout(() => onTextChange(currentValue), TEXT_CHANGE_DELAY_MS);
    return () => clearTimeout(id);
  }, [currentValue, onTextChange]);

  const reloadFromServer = useCallback(() => {
    setBase(value);
    setCurrentValue(value);
    setDryRunResult(null);
    setServerResult(null);
    setConflict(null);
    setMoved(null);
    setDiffMode(null);
    if (draftKey) clearDraft(draftKey);
  }, [value, draftKey]);

  const discardEdits = useCallback(() => {
    setCurrentValue(base);
    setDryRunResult(null);
    setServerResult(null);
    setConflict(null);
    setMoved(null);
    setDiffMode(null);
    if (draftKey) clearDraft(draftKey);
  }, [base, draftKey]);

  // The edits on the version on the cluster now, which becomes what they
  // started from; where both changed a field, its value there.
  const loadMoved = useCallback((c: EditConflict) => {
    setOlder(value);
    setBase(c.live);
    setCurrentValue(c.rebased);
    if (draftKey) setDraft(draftKey, { base: c.live, text: c.rebased });
    setConflict(null);
    setMoved(c.fields);
    setDryRunResult(null);
    setServerResult(null);
    setDiffMode(null);
  }, [draftKey, value]);

  // The cluster's version changed while the edits were made: move them onto it.
  const moveEdits = useCallback(async () => {
    if (!onRebase || rebasing) return;
    setRebasing(true);
    try {
      const c = await onRebase(currentValue, base);
      if (!c) return;
      if (c.fields.length > 0) setConflict(c);
      else loadMoved(c);
    } finally {
      setRebasing(false);
    }
  }, [onRebase, rebasing, currentValue, base, loadMoved]);

  const handleChange = useCallback(
    (v: string | undefined) => {
      const val = v ?? "";
      setCurrentValue(val);
      if (draftKey) setDraft(draftKey, { base, text: val });
      // A dry run describes the text it ran on.
      setDryRunResult(null);
      setServerResult(null);
      setMoved(null);
      setDiffMode((m) => (m === "server" ? null : m));
      onChange?.(val);
    },
    [onChange, draftKey, base]
  );

  const handleApply = useCallback(async (opts?: { overwrite?: boolean }) => {
    if (!onApply || applying) return;
    // A YAML that doesn't parse says where, without asking the server.
    const problem = yamlProblem(currentValue);
    if (problem) {
      setDryRunResult({ ok: false, message: problem });
      return;
    }
    setApplying(true);
    try {
      const result = await onApply(currentValue, base, opts);
      if (result === true) {
        // The saved text is the new base, so the server's next version
        // replaces it in the editor.
        setBase(currentValue);
        if (draftKey) clearDraft(draftKey);
        setDryRunResult(null);
        setServerResult(null);
        setConflict(null);
        setMoved(null);
        setDiffMode(null);
      } else if (result && typeof result === "object") {
        setConflict(result.conflict);
      }
    } finally {
      setApplying(false);
    }
  }, [onApply, currentValue, base, applying, draftKey]);

  const handleDryRun = useCallback(async () => {
    if (!onDryRun || validating) return;
    const problem = yamlProblem(currentValue);
    if (problem) {
      setDryRunResult({ ok: false, message: problem });
      return;
    }
    setValidating(true);
    setDryRunResult(null);
    try {
      const outcome = await onDryRun(currentValue, base);
      if (outcome.conflict) {
        setConflict(outcome.conflict);
      } else if (outcome.error) {
        setDryRunResult({ ok: false, message: outcome.error, reason: outcome.reason });
      } else {
        setDryRunResult({ ok: true, message: t("yamlEditor.dryRunValidationPassed") });
        setServerResult(outcome.result ?? null);
      }
    } catch (e: unknown) {
      setDryRunResult({ ok: false, message: e instanceof Error ? e.message : t("yamlEditor.validationFailed") });
    } finally {
      setValidating(false);
    }
  }, [onDryRun, currentValue, base, validating]);

  // Ctrl/Cmd+S to save
  useEffect(() => {
    if (readOnly || !onApply) return;
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        // Only intercept if the editor area is focused
        if (containerRef.current?.contains(document.activeElement) || containerRef.current === document.activeElement) {
          e.preventDefault();
          if (hasChanges) void handleApply();
        }
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [readOnly, onApply, hasChanges, handleApply]);

  const handleCopy = () => void copy(currentValue);

  return (
    <div ref={containerRef} className="flex flex-col h-full kg-card-flat overflow-hidden" role="region" aria-label={t("yamlEditor.yamlEditor")}>
      {/* Toolbar */}
      <div className="flex items-center gap-2 px-4 py-2 border-b border-border shrink-0" role="toolbar" aria-label={t("yamlEditor.editorActions")}>
        {readOnly && (
          <div className="flex items-center gap-1.5 text-xs text-content-tertiary">
            <Lock className="w-3.5 h-3.5" />
            <span>{t("yamlEditor.readOnly")}</span>
          </div>
        )}

        <div className="flex-1" />

        {/* Diff toggle */}
        {(hasChanges || originalValue !== undefined) && (
          <Button
            onClick={() => setDiffMode((m) => (m === "edits" ? null : "edits"))}
            aria-pressed={diffMode === "edits"}
            aria-label={diffMode === "edits" ? t("yamlEditor.hideDiffView") : t("yamlEditor.showDiffView")}
            size="xs"
            className={cn(
              diffMode === "edits" && "bg-accent-purple-muted text-accent-purple border-accent-purple-muted"
            )}
          >
            <GitCompare className="w-3.5 h-3.5" />
            {t("yamlEditor.diff")}
          </Button>
        )}

        {/* Copy */}
        <Button onClick={handleCopy} size="xs" aria-label={copied ? t("yamlEditor.copiedToClipboard") : t("yamlEditor.copyYamlToClipboard")}>
          {copied ? (
            <Check className="w-3.5 h-3.5 text-status-success" />
          ) : (
            <Copy className="w-3.5 h-3.5" />
          )}
          {copied ? t("common.copied") : t("common.copy")}
        </Button>

        {/* Dry-run validate */}
        {!readOnly && onDryRun && (
          <Button
            ref={validateRef}
            onClick={() => void handleDryRun()}
            disabled={!hasChanges || validating || applying}
            aria-label={validating ? t("yamlEditor.validatingChanges") : t("yamlEditor.validateChangesDryRun")}
            size="xs"
            className={cn(
              dryRunResult?.ok && "text-status-success border-status-success/30",
              dryRunResult && !dryRunResult.ok && "text-status-error border-status-error/30",
              (!hasChanges || validating || applying) && "opacity-50 cursor-not-allowed"
            )}
          >
            {validating ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : dryRunResult?.ok ? (
              <Check className="w-3.5 h-3.5" />
            ) : (
              <ShieldCheck className="w-3.5 h-3.5" />
            )}
            {validating ? t("yamlEditor.validating") : dryRunResult?.ok ? t("yamlEditor.valid") : t("yamlEditor.validate")}
          </Button>
        )}

        {/* What the server would store, after a passing dry run */}
        {serverResult !== null && (
          <Button
            onClick={() => setDiffMode((m) => (m === "server" ? null : "server"))}
            aria-pressed={diffMode === "server"}
            size="xs"
            title={t("yamlEditor.whatChangesHint")}
            className={cn(diffMode === "server" && "bg-accent-purple-muted text-accent-purple border-accent-purple-muted")}
          >
            <GitCompare className="w-3.5 h-3.5" />
            {t("yamlEditor.whatChanges")}
          </Button>
        )}

        {/* Apply */}
        {!readOnly && (
          <Button
            ref={applyRef}
            onClick={() => void handleApply()}
            disabled={!hasChanges || applying}
            aria-label={applying ? t("yamlEditor.applyingChanges") : t("yamlEditor.applyYamlChanges")}
            variant="primary"
            size="xs"
            className={cn(
              (!hasChanges || applying) && "opacity-50 cursor-not-allowed"
            )}
          >
            {applying ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Save className="w-3.5 h-3.5" />
            )}
            {applying ? t("yamlEditor.applying") : t("yamlEditor.apply")}
            {!readOnly && hasChanges && !applying && (
              <kbd className="ml-1 text-xs">{isMac ? '⌘S' : /* i18n-ignore */ 'Ctrl+S'}</kbd>
            )}
          </Button>
        )}
      </div>

      {readOnly && readOnlyNote && (
        <p className="flex items-start gap-2 border-b border-border bg-surface-secondary px-4 py-2 text-xs text-content-secondary">
          <Info className="mt-px size-3.5 shrink-0 text-content-tertiary" aria-hidden />
          {readOnlyNote}
        </p>
      )}

      {/* Why the dry run or the YAML failed, with Kubernetes' own words */}
      {dryRunResult && !dryRunResult.ok && (
        <div role="alert" className="flex items-start gap-2 border-b border-border bg-status-error-muted px-4 py-2 text-xs">
          <AlertTriangle className="mt-px size-3.5 shrink-0 text-status-error" aria-hidden />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="break-words font-medium text-status-error">{dryRunResult.message}</p>
            {dryRunResult.reason && <ErrorReason text={dryRunResult.reason} />}
          </div>
          <button type="button" className="shrink-0 rounded p-0.5 text-content-tertiary hover:text-content" aria-label={t("common.dismiss")} onClick={() => setDryRunResult(null)}>
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      )}

      {/* The cluster changed fields these edits change too: nothing was saved */}
      {conflict && (
        <div role="alert" className="space-y-2 border-b border-border bg-status-warning-muted px-4 py-2 text-xs text-content">
          <p className="flex items-start gap-2">
            <AlertTriangle className="mt-px size-3.5 shrink-0 text-status-warning" aria-hidden />
            <span className="min-w-0">{t("yamlEdit.conflict", { count: conflict.fields.length })}</span>
          </p>
          <ul className="ml-5.5 flex flex-wrap gap-1.5">
            {conflict.fields.map((f) => <li key={f}><code className="break-all rounded bg-surface-inset px-1 py-0.5 font-mono">{f}</code></li>)}
          </ul>
          <div className="ml-5.5 flex flex-wrap gap-2">
            <Button size="xs" variant="primary" onClick={() => loadMoved(conflict)}>{t("yamlEdit.loadWithMine")}</Button>
            <Button size="xs" aria-pressed={diffMode === "conflict"} onClick={() => setDiffMode((m) => (m === "conflict" ? null : "conflict"))}>
              <GitCompare className="size-3.5" aria-hidden />
              {t("yamlEdit.compare")}
            </Button>
            {!readOnly && onApply && (
              <Button size="xs" disabled={applying} onClick={() => void handleApply({ overwrite: true })}>{t("yamlEdit.overwrite")}</Button>
            )}
          </div>
        </div>
      )}

      {/* The edits are on the version on the cluster now */}
      {moved && !conflict && (
        <div role="status" className="flex items-start gap-2 border-b border-border bg-status-info-muted px-4 py-2 text-xs text-content">
          <Info className="mt-px size-3.5 shrink-0 text-accent" aria-hidden />
          <span className="min-w-0 flex-1 break-words">
            {moved.length > 0 ? t("yamlEdit.movedExcept", { count: moved.length, fields: moved.join(", ") }) : t("yamlEdit.moved")}
          </span>
          <button type="button" className="shrink-0 rounded p-0.5 text-content-tertiary hover:text-content" aria-label={t("common.dismiss")} onClick={() => setMoved(null)}>
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      )}

      {changedOnServer && !conflict && (
        <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2 border-b border-border bg-status-info-muted text-xs text-content">
          <span className="min-w-0 flex-1 basis-60">{t("yamlEdit.changedOnCluster")}</span>
          <div className="flex flex-wrap gap-2">
            {onRebase && (
              <Button size="xs" variant="primary" loading={rebasing} onClick={() => void moveEdits()}>{t("yamlEdit.moveEdits")}</Button>
            )}
            <Button size="xs" onClick={reloadFromServer}>{t("yamlEdit.discardMine")}</Button>
          </div>
        </div>
      )}

      {/* The edits are made in the editor; Apply sends what it holds. */}
      {showDiff && !readOnly && (
        <p className="flex items-center gap-2 border-b border-border bg-surface-secondary px-4 py-1.5 text-xs text-content-secondary">
          <Lock className="size-3.5 shrink-0 text-content-tertiary" aria-hidden />
          {t("yamlEditor.diffReadOnly")}
        </p>
      )}

      {/* Editor */}
      <div className="relative flex-1 overflow-hidden">
        <Suspense fallback={
          <div className="flex items-center justify-center h-full" role="status" aria-label={t("yamlEditor.loadingEditor")}>
            <div className="w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin" aria-hidden="true" />
            <span className="sr-only">{t("yamlEditor.loadingEditor2")}</span>
          </div>
        }>
        {showDiff ? (
          <YamlDiff
            original={diffMode === "server" ? base : diffMode === "conflict" ? (conflict?.live ?? base) : (originalValue ?? base)}
            modified={diffMode === "server" ? (serverResult ?? "") : currentValue}
          />
        ) : (
          <MonacoEditor
            height="100%"
            language="yaml"
            theme={monacoTheme}
            value={currentValue}
            onChange={handleChange}
            options={{
              ...YAML_EDITOR_OPTIONS,
              readOnly,
              renderLineHighlight: "line",
              bracketPairColorization: { enabled: true },
              guides: { indentation: true },
              tabSize: 2,
              padding: { ...YAML_EDITOR_OPTIONS.padding, bottom: HINT_PADDING },
            }}
            beforeMount={defineKubeglassThemes}
            onMount={(editor, monaco) => {
              editorRef.current = editor;
              editorKeys.mount(editor, monaco);
              if ((focusOnOpen || focusRequest) && !readOnly) editor.focus();
              reveal(editor, false);
              // Live YAML syntax validation
              const validateYaml = () => {
                const model = editor.getModel();
                if (!model) return;
                monaco.editor.setModelMarkers(model, "yaml-validator", manifestMarkers(model.getValue(), monaco.MarkerSeverity));
              };
              // Validate on load
              validateYaml();
              // Validate on change with debounce
              let timeout: ReturnType<typeof setTimeout>;
              editor.onDidChangeModelContent(() => {
                clearTimeout(timeout);
                timeout = setTimeout(validateYaml, 500);
              });
            }}
          />
        )}
        </Suspense>
        {!showDiff && editorKeys.hint}
      </div>

      {/* Status bar */}
      {dirty && (
        <div className="flex items-center gap-2 border-t border-border bg-status-warning-muted px-4 py-1 text-xs text-status-warning">
          <span className="size-1.5 shrink-0 rounded-full bg-status-warning" aria-hidden />
          <span className="flex-1">{restored && restored.text === currentValue ? t("yamlEditor.keptEdits") : t("yamlEditor.unsavedChanges")}</span>
          <Button size="xs" variant="ghost" onClick={discardEdits}>{t("yamlEditor.discard")}</Button>
        </div>
      )}
    </div>
  );
}
