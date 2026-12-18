// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Settings › Extensions: the extensions file in an editor, its mistakes
 * marked on their lines as you type (the server reads the text as it would
 * the file), what each entry adds, and saving it with a backup of the old
 * one. Admins save in a cluster; running on your own computer you can, and
 * can import k9s's plugins, hotkeys and aliases too.
 */
import type { Monaco } from "@monaco-editor/react";
import { Download, FilePlus2, Loader2, RotateCcw, Save } from "lucide-react";
import type { editor as MonacoEditorNS } from "monaco-editor";
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { HINT_PADDING, useEditorKeys } from "@/components/editor/editorKeys";
import { MonacoEditor } from "@/components/editor/lazyMonaco";
import { defineKubeglassThemes, useMonacoTheme, YAML_EDITOR_OPTIONS } from "@/components/editor/monacoThemes";
import { kubeToast } from "@/components/notifications/Toast";
import { QueryError } from "@/components/shared/QueryError";
import { Button } from "@/components/ui";
import { useClusterInfo } from "@/hooks/kube-query";
import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { useExtensionsFile, useSaveExtensions, useValidateExtensions } from "@/hooks/useExtensions";
import { t } from "@/i18n";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { ApiError } from "@/lib/api";
import { keyConflicts } from "@/lib/extension-keys";
import type { ExtensionProblem, ExtensionsFile } from "@/lib/extensions";
import { cn, isMac } from "@/lib/utils";

import { EXTENSIONS_EXAMPLE } from "./extensionsExample";
import { ExtensionsPreview } from "./ExtensionsPreview";

const K9sImportDialog = lazy(() => import("./K9sImportDialog").then((m) => ({ default: m.K9sImportDialog })));

/** How long typing rests before the server checks the text. */
const CHECK_AFTER_MS = 300;

/** The nearest ancestor that scrolls, or null for the page itself. */
export function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p);
    if (overflowY === "auto" || overflowY === "scroll") return p;
  }
  return null;
}

/** True once el has come near the screen, so Monaco loads only for people who scroll to it. */
function useSeen(ref: React.RefObject<HTMLElement | null>): boolean {
  // Without IntersectionObserver (old browsers, tests) it loads at once.
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const el = ref.current;
    if (seen || !el) return;
    // The margin counts only on the root, and the page scrolls inside <main>,
    // so the root is the scrolling ancestor; with the viewport the editor
    // would load only once it was already on screen.
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setSeen(true);
    }, { root: scrollParent(el), rootMargin: "300px" });
    io.observe(el);
    return () => io.disconnect();
  }, [ref, seen]);
  return seen;
}

/** text, once it has stopped changing for ms. */
function useSettled(text: string | undefined, ms: number): string | undefined {
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    const id = setTimeout(() => setSettled(text), ms);
    return () => clearTimeout(id);
  }, [text, ms]);
  return settled;
}

/** An edit and the version of the file it started from. */
interface Edit {
  text: string;
  baseHash: string;
  baseText: string;
}

export function ExtensionsEditor() {
  const rootRef = useRef<HTMLDivElement>(null);
  const seen = useSeen(rootRef);
  const file = useExtensionsFile(seen);
  const save = useSaveExtensions();
  const registry = useKindRegistry();
  const { data: clusterInfo } = useClusterInfo();
  const localShell = clusterInfo?.localShellEnabled === true;
  const mobile = useIsMobile();
  const [edit, setEdit] = useState<Edit | null>(null);
  const [importing, setImporting] = useState(false);
  const statusId = useId();
  const problemsId = useId();

  const disk = file.data;
  const text = edit?.text ?? disk?.content ?? "";
  const dirty = !!edit && edit.text !== edit.baseText;
  const changedOnDisk = !!edit && !!disk && disk.hash !== edit.baseHash;
  // Edits undone back to what was read follow the file again.
  if (edit && !dirty && changedOnDisk) setEdit(null);

  const checked = useSettled(disk ? text : undefined, CHECK_AFTER_MS);
  const validation = useValidateExtensions(checked);
  const problems = useMemo(() => validation.data?.problems ?? [], [validation.data]);
  // A YAML mistake leaves the server nothing to read; the preview keeps the
  // last text it could read until the mistake is fixed.
  const fresh = validation.data?.file;
  const unreadable = problems.length > 0 && (!fresh || Object.keys(fresh).length === 0);
  const [lastRead, setLastRead] = useState<ExtensionsFile | undefined>(undefined);
  if (fresh && !unreadable && fresh !== lastRead) setLastRead(fresh);
  const parsed = unreadable ? lastRead : fresh ?? lastRead;
  const conflicts = useMemo(() => keyConflicts(parsed, (name) => registry.resolve(name)), [parsed, registry]);
  const checking = checked !== text || validation.isFetching;

  const onChange = useCallback((value: string | undefined) => {
    if (!disk) return;
    const v = value ?? "";
    setEdit((e) => (e ? { ...e, text: v } : { text: v, baseHash: disk.hash, baseText: disk.content }));
  }, [disk]);

  const canSave = !!disk?.canSave && dirty && !checking && problems.length === 0 && !save.isPending;

  const doSave = useCallback(async (force = false) => {
    if (!edit) return;
    try {
      const saved = await save.mutateAsync({ content: edit.text, baseHash: edit.baseHash, force });
      setEdit(null);
      kubeToast.success(saved?.backup ? t("extensionsEditor.savedBackup", { backup: saved.backup }) : t("extensionsEditor.saved"));
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.errorCode === "conflict") {
        kubeToast.error(t("extensionsEditor.changedOnDisk"));
        void file.refetch();
      } else {
        kubeToast.error(e instanceof ApiError && e.detail ? `${e.message} ${e.detail}` : e instanceof Error ? e.message : t("extensionsEditor.saveFailed"));
      }
    }
  }, [edit, save, file]);

  // Ctrl-S or ⌘S in the editor saves.
  const saveRef = useRef<() => void>(() => {});
  useEffect(() => {
    saveRef.current = () => { if (canSave) void doSave(); };
  });

  // Monaco, its markers on the lines with problems, and jumping to a line.
  const editorRef = useRef<MonacoEditorNS.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [mounted, setMounted] = useState(false);
  const editorKeys = useEditorKeys();
  useEffect(() => {
    const ed = editorRef.current;
    const monaco = monacoRef.current;
    const model = ed?.getModel();
    if (!mounted || !monaco || !model) return;
    const lines = model.getLineCount();
    monaco.editor.setModelMarkers(model, "extensions", problems.filter((p) => p.line).map((p) => {
      const line = Math.min(p.line!, lines);
      return { severity: monaco.MarkerSeverity.Error, message: p.text, startLineNumber: line, endLineNumber: line, startColumn: 1, endColumn: model.getLineMaxColumn(line) };
    }));
  }, [problems, mounted, text]);

  const goTo = (line: number) => {
    const ed = editorRef.current;
    if (ed) {
      ed.revealLineInCenter(line);
      ed.setPosition({ lineNumber: line, column: 1 });
      ed.focus();
      return;
    }
    const ta = textareaRef.current;
    if (ta) {
      const lines = ta.value.split("\n");
      const at = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
      ta.focus();
      ta.setSelectionRange(at, at + (lines[line - 1]?.length ?? 0));
    }
  };

  const monacoTheme = useMonacoTheme();
  const readOnly = !disk?.canSave;

  let notice: React.ReactNode = null;
  if (disk && !disk.canSave) {
    notice = disk.saveBlocked === "admin"
      ? t("extensionsEditor.blocked.admin")
      : disk.saveBlocked === "readOnly"
        ? t("extensionsEditor.blocked.readOnly")
        : t(disk.inCluster ? "extensionsEditor.blocked.notWritableCluster" : "extensionsEditor.blocked.notWritable", { detail: disk.notWritable ?? "" });
  }

  const status = !disk
    ? ""
    : checking
      ? t("extensionsEditor.status.checking")
      : problems.length > 0
        ? t("extensionsEditor.status.problems", { count: problems.length })
        : dirty
          ? t("extensionsEditor.status.unsaved")
          : t("extensionsEditor.status.ok");

  return (
    <div ref={rootRef} className="space-y-3">
      {file.isError ? (
        <QueryError error={file.error} onRetry={() => void file.refetch()} compact />
      ) : !disk ? (
        <div className="flex h-40 items-center justify-center rounded-md border border-border bg-surface-inset" role="status" aria-label={t("extensionsEditor.loading")}>
          <Loader2 className="size-5 animate-spin text-content-tertiary" aria-hidden />
        </div>
      ) : (
        <>
          {notice && <p className="rounded-md border border-border bg-surface-inset px-3 py-2 kg-text-small text-content-secondary">{notice}</p>}
          {disk.canSave && disk.inCluster && <p className="kg-text-small text-content-tertiary">{t("extensionsEditor.inCluster")}</p>}
          {changedOnDisk && dirty && (
            <div role="status" className="flex flex-wrap items-center gap-2 rounded-md border border-status-info/40 bg-status-info-muted px-3 py-2 kg-text-small text-content">
              <span className="min-w-0 flex-1">{t("extensionsEditor.changedOnDisk")}</span>
              <Button size="xs" onClick={() => setEdit(null)}>{t("extensionsEditor.loadFile")}</Button>
              {disk.canSave && <Button size="xs" disabled={problems.length > 0 || checking} onClick={() => void doSave(true)}>{t("extensionsEditor.saveAnyway")}</Button>}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2" role="toolbar" aria-label={t("extensionsEditor.toolbar")}>
            <span id={statusId} role="status" aria-live="polite" className={cn("mr-auto kg-text-small", problems.length > 0 && !checking ? "text-status-error" : "text-content-tertiary")}>{status}</span>
            {disk.canImport && (
              <Button size="xs" iconLeft={<Download className="size-3.5" />} onClick={() => setImporting(true)} disabled={dirty} title={dirty ? t("extensionsEditor.importAfterSave") : undefined}>
                {t("extensionsEditor.importK9s")}
              </Button>
            )}
            {!readOnly && !text.trim() && (
              <Button size="xs" iconLeft={<FilePlus2 className="size-3.5" />} onClick={() => onChange(EXTENSIONS_EXAMPLE)}>{t("extensionsEditor.startExample")}</Button>
            )}
            {dirty && <Button size="xs" variant="ghost" iconLeft={<RotateCcw className="size-3.5" />} onClick={() => setEdit(null)}>{t("extensionsEditor.revert")}</Button>}
            {!readOnly && (
              <Button
                size="xs"
                variant="primary"
                disabled={!canSave}
                onClick={() => void doSave()}
                title={problems.length > 0 ? t("extensionsEditor.fixFirst") : undefined}
                iconLeft={save.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                aria-keyshortcuts={isMac ? "Meta+S" : "Control+S"}
              >
                {t("extensionsEditor.save")}
              </Button>
            )}
          </div>

          {mobile ? (
            <textarea
              ref={textareaRef}
              value={text}
              onChange={(e) => onChange(e.target.value)}
              readOnly={readOnly}
              rows={16}
              // YAML reads by its indentation, so long lines scroll instead of wrapping.
              wrap="off"
              spellCheck={false}
              aria-label={t("extensionsEditor.editorLabel")}
              aria-describedby={`${statusId} ${problemsId}`}
              aria-invalid={problems.length > 0}
              className="kg-input block w-full overflow-x-auto whitespace-pre px-2.5 py-2 font-mono kg-text-small"
            />
          ) : (
            <div className="relative h-96 overflow-hidden rounded-md border border-border">
              <Suspense fallback={<div className="flex h-full items-center justify-center" role="status" aria-label={t("extensionsEditor.loading")}><Loader2 className="size-5 animate-spin text-content-tertiary" aria-hidden /></div>}>
                <MonacoEditor
                  height="100%"
                  language="yaml"
                  theme={monacoTheme}
                  value={text}
                  onChange={onChange}
                  options={{ ...YAML_EDITOR_OPTIONS, readOnly, tabSize: 2, ariaLabel: t("extensionsEditor.editorLabel"), renderLineHighlight: "line", guides: { indentation: true }, padding: { ...YAML_EDITOR_OPTIONS.padding, bottom: HINT_PADDING } }}
                  beforeMount={defineKubeglassThemes}
                  onMount={(ed, monaco) => {
                    editorRef.current = ed;
                    monacoRef.current = monaco;
                    editorKeys.mount(ed, monaco);
                    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveRef.current());
                    setMounted(true);
                  }}
                />
              </Suspense>
              {editorKeys.hint}
            </div>
          )}

          <ProblemList id={problemsId} problems={problems} onGoTo={goTo} />

          <section aria-labelledby={`${problemsId}-preview`} className="rounded-md border border-border bg-surface-inset/40 p-3">
            <h3 id={`${problemsId}-preview`} className="mb-2 kg-text-small font-medium text-content">{t("extensionsEditor.preview.title")}</h3>
            {unreadable && lastRead && <p className="mb-2 kg-text-small text-content-tertiary">{t("extensionsEditor.preview.stale")}</p>}
            <ExtensionsPreview file={parsed ?? {}} conflicts={conflicts} registry={registry} localShell={localShell} />
          </section>
        </>
      )}
      {importing && (
        <Suspense fallback={null}>
          <K9sImportDialog open={importing} onClose={() => setImporting(false)} />
        </Suspense>
      )}
    </div>
  );
}

/** The mistakes, each a button that goes to its line. */
function ProblemList({ id, problems, onGoTo }: { id: string; problems: readonly ExtensionProblem[]; onGoTo: (line: number) => void }) {
  if (problems.length === 0) return <div id={id} hidden />;
  return (
    <ul id={id} className="space-y-1" aria-label={t("extensionsEditor.problems")}>
      {problems.map((p, i) => (
        <li key={`${i}:${p.text}`} className="kg-text-small text-status-error">
          {p.line ? (
            <button type="button" onClick={() => onGoTo(p.line!)} className="text-left hover:underline">
              <span className="font-mono">{t("extensionsEditor.line", { line: p.line })}</span> {p.text}
            </button>
          ) : p.text}
        </li>
      ))}
    </ul>
  );
}
