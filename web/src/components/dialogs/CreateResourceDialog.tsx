// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Create or apply objects from YAML, as kubectl apply --server-side -f
 * does: start from a template for any kind, paste, open or drop files, or
 * fetch a URL; check it all with a dry run, then apply. Each object gets
 * its own result, and a dry run shows what would change in objects that
 * already exist.
 */
import type { Monaco, OnMount } from "@monaco-editor/react";
import { useQueryClient } from "@tanstack/react-query";
import { dump } from "js-yaml";
import { ArrowLeft, FileCode, FileUp, Link2, Loader2, Upload, X } from "lucide-react";
import { Suspense, useCallback, useEffect, useEffectEvent, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import { GuardNotices, useGuard } from "@/components/dialogs/GuardNotices";
import { HINT_PADDING, useEditorKeys } from "@/components/editor/editorKeys";
import { MonacoEditor } from "@/components/editor/lazyMonaco";
import { defineKubeglassThemes, useMonacoTheme, YAML_EDITOR_OPTIONS } from "@/components/editor/monacoThemes";
import { YamlDiff } from "@/components/editor/YamlDiff";
import { kubeToast } from "@/components/notifications/Toast";
import { Button } from "@/components/ui";
import { useOnClusterSwitch } from "@/hooks/cluster/useOnClusterSwitch";
import { useAllowedNamespaces, useNamespaces } from "@/hooks/kube-query/resource-hooks";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { useLatest } from "@/hooks/useLatest";
import { t } from "@/i18n";
import type { KindDef } from "@/kinds/types";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { applyManifest, type ApplyResponse, type ApplyResult, fetchManifest } from "@/lib/apply";
import { writeClipboard } from "@/lib/clipboard";
import { useClusterMarks } from "@/lib/cluster-marks";
import { keyHere } from "@/lib/extension-keys";
import { manifestMarkers, readManifest } from "@/lib/manifest";
import { namespaceNameProblem } from "@/lib/namespace-name";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

import { hasWrittenTemplate, templateFor } from "./createTemplates";
import { ManifestObjectList } from "./ManifestObjectList";
import { objectRows, resultSucceeded } from "./manifestRows";

export interface CreateResourceDialogProps {
  open: boolean;
  onClose: () => void;
  /** The kind to start from: an id, plural, short name or kind name ("deployments", "deployment"). */
  initialTemplateKey?: string;
}

/** Files and fetched manifests larger than this are refused, as the server refuses URLs. */
const MAX_FILE_SIZE = 2 << 20;

type Editor = Parameters<OnMount>[0];

/**
 * Focuses an element as it appears: the URL field when From URL opens it,
 * and the button that takes the place of the one that was pressed.
 */
function focusWhenShown(el: HTMLElement | null) {
  el?.focus();
}

/** A dry run or apply, and the text and namespace it ran on. */
interface Outcome {
  response: ApplyResponse;
  text: string;
  namespace: string;
}

export function CreateResourceDialog({ open, onClose, initialTemplateKey }: CreateResourceDialogProps) {
  if (!open) return null;
  // Mounted afresh for each opening, so it starts from the kind asked for.
  // In <body>, so no page's stacking context keeps it under the terminal.
  return createPortal(<CreateResourceBody onClose={onClose} initialTemplateKey={initialTemplateKey} />, document.body);
}

/**
 * Says Create or apply closed because the tab moved to cluster, with Copy
 * for what was typed. It stays until closed, since nothing else keeps the
 * text; a copy that fails says so and offers the text again.
 */
function offerTyped(typed: string, cluster: string): void {
  const failed = () => {
    kubeToast.error(t("resourceList.copyFailed"));
    offerTyped(typed, cluster);
  };
  const copy = () => {
    writeClipboard(typed).then(() => kubeToast.success(t("common.copied")), failed);
  };
  kubeToast.warning(t("createResource.closedOnSwitch", { cluster }), { duration: Infinity, closeButton: true, action: { label: t("common.copy"), onClick: copy } });
}

function CreateResourceBody({ onClose, initialTemplateKey }: Omit<CreateResourceDialogProps, "open">) {
  const registry = useKindRegistry();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const marks = useClusterMarks();
  const monacoTheme = useMonacoTheme();
  const titleId = useId();
  const nsListId = useId();
  const trapRef = useFocusTrap<HTMLDivElement>(true);

  const [startKind] = useState(() => (initialTemplateKey ? registry.resolve(initialTemplateKey) : undefined) ?? registry.resolve("deployments"));
  const [templateId, setTemplateId] = useState(startKind?.id ?? "");
  const [pristine, setPristine] = useState(() => (startKind ? templateFor(startKind) : ""));
  const [text, setText] = useState(pristine);

  const currentNamespace = useAppStore((s) => s.currentNamespace);
  // Showing every namespace, objects go to the cluster's default namespace if it has one.
  const clusterDefault = useAppStore((s) => s.clusterMarks?.[s.currentContext]?.defaultNamespace);
  const allowed = useAllowedNamespaces();
  const [namespace, setNamespace] = useState(() => (currentNamespace && currentNamespace !== "all" ? currentNamespace : clusterDefault ?? allowed[0] ?? "default"));
  const { data: namespaceNames } = useNamespaces({ select: (list) => list.map((n) => n.metadata.name) });
  const namespaceProblem = namespaceNameProblem(namespace);
  const namespaceValid = !namespaceProblem;

  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [appliedText, setAppliedText] = useState<string>();
  const [busy, setBusy] = useState<"validate" | "apply" | null>(null);
  const [requestError, setRequestError] = useState<string>();
  const [diffOf, setDiffOf] = useState<number | null>(null);
  const [confirming, setConfirming] = useState<{ what: "discard" } | { what: "apply"; force?: boolean } | { what: "template"; id: string } | null>(null);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [urlOpen, setUrlOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [urlError, setUrlError] = useState<string>();
  const [fetching, setFetching] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const [editorReady, setEditorReady] = useState(false);
  // Esc in the editor moves on to Validate, or the next control while it can't run.
  const validateRef = useRef<HTMLButtonElement>(null);
  const editorKeys = useEditorKeys(() => (validateRef.current?.disabled ? null : validateRef.current));

  // A result describes the text and namespace it ran on.
  const fresh = outcome && outcome.text === text && outcome.namespace === namespace ? outcome : null;
  const dirty = text.trim() !== "" && text !== pristine && text !== appliedText;
  // Beside the pages it outlives a cluster switch (the browser's Back can
  // make one), and closes then, as a confirmation does, rather than apply to
  // the cluster switched to. A list page's Create goes with its page, which
  // is keyed by cluster, as the switch starts. Either way it keeps no draft,
  // so what was typed is offered to copy.
  useOnClusterSwitch(true, onClose);
  const [openedOn] = useState(() => useAppStore.getState().currentContext);
  const typedRef = useLatest(dirty ? text : null);
  useEffect(() => () => {
    // The page goes as the address names another cluster (the browser's
    // Back), before the switch it asks for starts.
    const s = useAppStore.getState();
    const addressed = new URLSearchParams(window.location.search).get("ctx");
    const to = s.isSwitchingContext ? s.switchingContextName : addressed && addressed !== s.currentContext ? addressed : s.currentContext;
    const typed = typedRef.current;
    if (typed !== null && to !== openedOn) offerTyped(typed, to);
  }, [openedOn, typedRef]);
  const objects = useMemo(() => readManifest(text), [text]);
  const rows = useMemo(() => objectRows(objects, fresh?.response, registry, namespace), [objects, fresh, registry, namespace]);
  const guard = useMemo(() => ({ objects: objects.flatMap((o) => (o.object ? [o.object as { metadata?: { name?: string; labels?: Record<string, string>; annotations?: Record<string, string> } }] : [])) }), [objects]);
  const { notices } = useGuard(guard);
  const doneApplying = !!fresh && !fresh.response.dryRun && fresh.response.failed === 0;

  // Every kind the cluster takes new objects of: written templates first.
  const templateGroups = useMemo(() => {
    const creatable = registry.kinds.filter((k) => k.creatable);
    const label = (k: KindDef) => (k.group && creatable.some((o) => o !== k && o.kind === k.kind) ? `${k.kind} (${k.group})` : k.kind);
    const byLabel = (a: { label: string }, b: { label: string }) => a.label.localeCompare(b.label);
    const common = creatable.filter(hasWrittenTemplate).map((k) => ({ value: k.id, label: label(k) })).sort(byLabel);
    const rest = creatable.filter((k) => !hasWrittenTemplate(k)).map((k) => ({ value: k.id, label: k.group ? `${k.kind} (${k.group})` : k.kind })).sort(byLabel);
    return { common, rest };
  }, [registry]);

  const replaceText = useCallback((next: string, nextPristine?: string) => {
    setText(next);
    if (nextPristine !== undefined) setPristine(nextPristine);
    setDiffOf(null);
    setRequestError(undefined);
  }, []);

  const applyTemplate = useCallback((id: string) => {
    const kind = registry.resolve(id);
    if (!kind) return;
    const tpl = templateFor(kind);
    setTemplateId(id);
    replaceText(tpl, tpl);
    setConfirming(null);
  }, [registry, replaceText]);

  const chooseTemplate = (id: string) => {
    if (dirty) setConfirming({ what: "template", id });
    else applyTemplate(id);
  };

  /** Puts a file's or URL's text in the editor: in place of a template, after anything written. */
  const loadText = useCallback((source: string, content: string) => {
    const untouched = text.trim() === "" || text === pristine;
    replaceText(untouched ? content : `${text.trimEnd()}\n---\n${content}`);
    setNotice({ text: untouched ? t("createResource.loaded", { source }) : t("createResource.added", { source }) });
  }, [text, pristine, replaceText]);

  const loadFiles = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    const tooBig = files.find((f) => f.size > MAX_FILE_SIZE);
    if (tooBig) {
      setNotice({ text: t("createResource.fileTooLarge", { name: tooBig.name }), error: true });
      return;
    }
    try {
      const texts = await Promise.all(files.map((f) => f.text()));
      loadText(files.map((f) => f.name).join(", "), `${texts.map((s) => s.trimEnd()).join("\n---\n")}\n`);
    } catch {
      setNotice({ text: t("createResource.fileUnreadable"), error: true });
    }
  }, [loadText]);

  const fetchUrl = async () => {
    if (!url.trim() || fetching) return;
    setFetching(true);
    setUrlError(undefined);
    try {
      loadText(url.trim(), await fetchManifest(url.trim()));
      setUrlOpen(false);
      setUrl("");
    } catch (e: unknown) {
      setUrlError(e instanceof Error ? e.message : t("createResource.fetchFailed"));
    } finally {
      setFetching(false);
    }
  };

  const run = useCallback(async (dryRun: boolean, force = false) => {
    if (!text.trim() || !namespaceValid || busy) return;
    setConfirming(null);
    setBusy(dryRun ? "validate" : "apply");
    setRequestError(undefined);
    setDiffOf(null);
    try {
      const response = await applyManifest(text, { namespace, dryRun, force });
      setOutcome({ response, text, namespace });
      if (!dryRun) {
        if (response.failed === 0) setAppliedText(text);
        const ok = response.results.filter(resultSucceeded);
        if (ok.length > 0) void queryClient.invalidateQueries({ queryKey: ["objects"] });
        if (ok.some((r) => r.kind === "CustomResourceDefinition")) void queryClient.invalidateQueries({ queryKey: ["api-groups"] });
        if (ok.some((r) => r.kind === "Namespace")) void queryClient.invalidateQueries({ queryKey: ["namespaces"] });
      }
    } catch (e: unknown) {
      setRequestError(e instanceof Error ? e.message : t("createResource.requestFailed"));
    } finally {
      setBusy(null);
    }
  }, [text, namespace, namespaceValid, busy, queryClient]);

  // On production an apply asks first, and so does one that takes over the fields another manager owns.
  const apply = useCallback((force = false) => {
    if (marks.production) setConfirming({ what: "apply", force });
    else void run(false, force);
  }, [marks.production, run]);

  const requestClose = useCallback(() => {
    if (dirty) setConfirming({ what: "discard" });
    else onClose();
  }, [dirty, onClose]);

  const closeDiff = () => {
    setDiffOf(null);
    editorRef.current?.focus();
  };

  // ⌘/Ctrl+Enter applies and with Shift validates, in the editor too: the
  // listener runs before Monaco's own Ctrl+Enter (insert a line).
  const onShortcut = useEffectEvent((e: KeyboardEvent) => {
    if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.shiftKey) void run(true);
    else apply();
  });
  // Escape steps back, unless the editor used it (to close a suggestion, or
  // to move on to the next control): it never asks to discard from there.
  const onEscape = useEffectEvent((e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (e.target instanceof Element && e.target.closest(".monaco-editor")) return;
    e.preventDefault();
    if (confirming) setConfirming(null);
    else if (diffOf !== null) closeDiff();
    else requestClose();
  });
  useEffect(() => {
    const capture = (e: KeyboardEvent) => onShortcut(e);
    const bubble = (e: KeyboardEvent) => onEscape(e);
    window.addEventListener("keydown", capture, true);
    window.addEventListener("keydown", bubble);
    return () => {
      window.removeEventListener("keydown", capture, true);
      window.removeEventListener("keydown", bubble);
    };
  }, []);

  // YAML errors and warnings as you type; the API server's errors once it answered.
  useEffect(() => {
    const model = editorRef.current?.getModel();
    const monaco = monacoRef.current;
    if (!model || !monaco) return;
    const id = setTimeout(() => monaco.editor.setModelMarkers(model, "manifest", manifestMarkers(text, monaco.MarkerSeverity)), 300);
    return () => clearTimeout(id);
  }, [text, editorReady]);
  useEffect(() => {
    const model = editorRef.current?.getModel();
    const monaco = monacoRef.current;
    if (!model || !monaco) return;
    const failed = fresh?.response.results.filter((r) => r.action === "error") ?? [];
    monaco.editor.setModelMarkers(model, "apply", failed.map((r) => ({
      severity: monaco.MarkerSeverity.Error,
      message: r.message ?? "",
      startLineNumber: r.line,
      startColumn: 1,
      endLineNumber: r.line,
      endColumn: model.getLineMaxColumn(Math.min(r.line, model.getLineCount())),
    })));
  }, [fresh, editorReady]);

  const revealLine = useCallback((line: number) => {
    setDiffOf(null);
    const editor = editorRef.current;
    if (!editor) return;
    editor.revealLineInCenter(line);
    editor.setPosition({ lineNumber: line, column: 1 });
    editor.focus();
  }, []);

  const openObject = useCallback((href: string) => {
    onClose();
    void navigate(href);
  }, [onClose, navigate]);

  const diffResult: ApplyResult | undefined = diffOf !== null ? fresh?.response.results[diffOf] : undefined;
  const conflicts = fresh?.response.results.filter((r) => r.conflict).length ?? 0;
  const canRun = !!text.trim() && namespaceValid && !busy;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center sm:p-6">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" aria-hidden="true" />
      <div
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative flex h-full w-full flex-col overflow-hidden border-border bg-surface-elevated shadow-dropdown motion-safe:animate-fade-in sm:h-[min(calc(100dvh-3rem),57.5rem)] sm:max-w-[77.5rem] sm:rounded-xl sm:border"
        onDragEnterCapture={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
        onDragOverCapture={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); e.stopPropagation(); } }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
        onDropCapture={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          e.stopPropagation();
          setDragging(false);
          void loadFiles([...e.dataTransfer.files]);
        }}
      >
        {/* Header */}
        <div className="flex shrink-0 items-start gap-3 border-b border-border px-4 py-3 sm:px-5">
          <FileCode className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-sm font-semibold text-content">{t("createResource.title")}</h2>
            <p className="mt-0.5 hidden text-xs text-content-secondary sm:block">{t("createResource.subtitle")}</p>
          </div>
          {/* Until the editor takes the focus, the dialog's first field has it, not Close. */}
          <Button size="sm" className="px-1.5" onClick={requestClose} aria-label={t("common.close")} data-skip-first-focus="">
            <X className="size-4" />
          </Button>
        </div>

        {/* Where the YAML comes from, and where it goes */}
        <div className="flex shrink-0 flex-wrap items-end gap-x-3 gap-y-2 border-b border-border px-4 py-2.5 sm:px-5">
          <label className="flex min-w-[9rem] flex-1 basis-0 flex-col gap-1 sm:max-w-[18rem]">
            <span className="text-xs font-medium text-content-secondary">{t("createResource.template")}</span>
            <select className="kg-select h-8 py-0 text-xs" value={templateId} onChange={(e) => chooseTemplate(e.target.value)}>
              {!templateId && <option value="" disabled>{t("createResource.chooseTemplate")}</option>}
              <optgroup label={t("createResource.commonKinds")}>
                {templateGroups.common.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </optgroup>
              {templateGroups.rest.length > 0 && (
                <optgroup label={t("createResource.allKinds")}>
                  {templateGroups.rest.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </optgroup>
              )}
            </select>
          </label>
          <label className="flex min-w-[9rem] flex-1 basis-0 flex-col gap-1 sm:max-w-[18rem]">
            <span className="truncate text-xs font-medium text-content-secondary">
              {t("createResource.namespace")} <span className="hidden font-normal text-content-tertiary sm:inline">{t("createResource.namespaceHint")}</span>
            </span>
            <input
              className={cn("kg-input h-8 py-0 text-xs pointer-coarse:h-11", !namespaceValid && "border-status-error")}
              value={namespace}
              onChange={(e) => setNamespace(e.target.value.trim())}
              list={nsListId}
              spellCheck={false}
              autoCapitalize="none"
              aria-invalid={!namespaceValid || undefined}
              aria-describedby={namespaceValid ? undefined : `${nsListId}-error`}
            />
            <datalist id={nsListId}>
              {(namespaceNames ?? []).map((n) => <option key={n} value={n} />)}
            </datalist>
          </label>
          <div className="ml-auto flex items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept=".yaml,.yml,.json,application/json,application/yaml,text/yaml,text/plain"
              multiple
              hidden
              onChange={(e) => {
                void loadFiles([...(e.target.files ?? [])]);
                e.target.value = "";
              }}
            />
            <Button iconLeft={<FileUp className="size-3.5" />} onClick={() => fileRef.current?.click()}>{t("createResource.openFile")}</Button>
            <Button iconLeft={<Link2 className="size-3.5" />} aria-expanded={urlOpen} onClick={() => { setUrlOpen((v) => !v); setUrlError(undefined); }}>{t("createResource.fromUrl")}</Button>
          </div>
          {!namespaceValid && (
            <p id={`${nsListId}-error`} className="basis-full text-xs text-status-error" role="alert">{namespaceProblem}</p>
          )}
          {urlOpen && (
            <form
              className="flex basis-full flex-wrap items-start gap-2"
              onSubmit={(e) => { e.preventDefault(); void fetchUrl(); }}
            >
              <div className="min-w-0 flex-1">
                <input
                  className={cn("kg-input h-8 w-full py-0 text-xs pointer-coarse:h-11", urlError && "border-status-error")}
                  type="url"
                  inputMode="url"
                  placeholder="https://raw.githubusercontent.com/org/repo/main/app.yaml"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  aria-label={t("createResource.urlLabel")}
                  aria-invalid={!!urlError || undefined}
                  ref={focusWhenShown}
                />
                <p className={cn("mt-1 text-xs", urlError ? "text-status-error" : "text-content-tertiary")} role={urlError ? "alert" : undefined}>
                  {urlError ?? t("createResource.urlHint")}
                </p>
              </div>
              <Button type="submit" variant="primary" loading={fetching} disabled={!url.trim()}>{t("createResource.fetch")}</Button>
            </form>
          )}
          {notice && (
            <p className={cn("basis-full text-xs", notice.error ? "text-status-error" : "text-content-secondary")} role="status">{notice.text}</p>
          )}
        </div>

        {/* The YAML, and what the cluster says about each object; one above
            the other, they scroll when the window is too short for both. */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
          <div className="relative min-h-[14rem] flex-1 shrink-0 lg:min-h-0 lg:shrink" aria-label={t("createResource.yamlEditor")}>
            <Suspense fallback={<div className="flex h-full items-center justify-center text-xs text-content-tertiary">{t("createResource.loadingEditor")}</div>}>
              <div className="absolute inset-0">
                <MonacoEditor
                  height="100%"
                  language="yaml"
                  theme={monacoTheme}
                  value={text}
                  onChange={(v) => setText(v ?? "")}
                  options={{
                    ...YAML_EDITOR_OPTIONS,
                    automaticLayout: true,
                    renderLineHighlight: "line",
                    bracketPairColorization: { enabled: true },
                    guides: { indentation: true },
                    tabSize: 2,
                    padding: { ...YAML_EDITOR_OPTIONS.padding, bottom: HINT_PADDING },
                    // Dropped files are read by the dialog, not pasted as paths.
                    dropIntoEditor: { enabled: false },
                  }}
                  beforeMount={defineKubeglassThemes}
                  onMount={(editor, monaco) => {
                    editorRef.current = editor;
                    monacoRef.current = monaco;
                    editorKeys.mount(editor, monaco);
                    setEditorReady(true);
                    // Ready to paste into.
                    editor.focus();
                  }}
                />
              </div>
            </Suspense>
            {editorKeys.hint}
              {diffResult && (
                <div className="absolute inset-0 flex flex-col bg-surface-elevated">
                  <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-xs">
                    <Button ref={focusWhenShown} size="xs" className="shrink-0" iconLeft={<ArrowLeft className="size-3.5" />} onClick={closeDiff}>{t("createResource.backToYaml")}</Button>
                    <span className="min-w-0 truncate text-content-secondary">
                      {t("createResource.diffTitle", { kind: diffResult.kind ?? "", name: diffResult.name ?? "" })}
                    </span>
                  </div>
                  <div className="min-h-0 flex-1">
                    <Suspense fallback={<div className="flex h-full items-center justify-center text-xs text-content-tertiary">{t("createResource.loadingEditor")}</div>}>
                      <YamlDiff original={yamlText(diffResult.before)} modified={yamlText(diffResult.after)} />
                    </Suspense>
                  </div>
                </div>
              )}
            {dragging && (
              <div className="pointer-events-none absolute inset-2 z-10 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-accent bg-surface-elevated/90 text-sm text-content">
                <Upload className="size-6 text-accent" aria-hidden />
                {t("createResource.dropHere")}
              </div>
            )}
          </div>

          <ManifestObjectList
            hidden={!!diffResult}
            rows={rows}
            outcome={fresh?.response}
            requestError={requestError}
            conflicts={conflicts}
            busy={busy}
            onForce={() => apply(true)}
            onReveal={revealLine}
            onDiff={setDiffOf}
            diffOf={diffOf}
            onOpen={openObject}
          />
        </div>

        {/* Production and GitOps notices, the confirmation, the buttons */}
        <div className="shrink-0 border-t border-border px-4 py-3 sm:px-5">
          {confirming ? (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center" role="alertdialog" aria-label={confirmTitle(confirming.what)}>
              <div className="min-w-0 flex-1 space-y-2">
                <p className="text-sm font-medium text-content">{confirmTitle(confirming.what)}</p>
                {confirming.what === "apply" && <GuardNotices notices={notices} />}
              </div>
              <div className="flex shrink-0 justify-end gap-2">
                <Button ref={focusWhenShown} size="sm" onClick={() => setConfirming(null)}>{t("createResource.keepEditing")}</Button>
                {confirming.what === "discard" && <Button size="sm" variant="danger" onClick={onClose}>{t("createResource.discard")}</Button>}
                {confirming.what === "template" && <Button size="sm" variant="danger" onClick={() => applyTemplate(confirming.id)}>{t("createResource.replace")}</Button>}
                {confirming.what === "apply" && <Button size="sm" variant="primary" onClick={() => void run(false, confirming.force)}>{t("createResource.apply")}</Button>}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              {/* On a phone the confirmation before applying shows them. */}
              {notices.length > 0 && <GuardNotices notices={notices} className="hidden min-w-0 flex-1 sm:block" />}
              <p className="hidden text-xs text-content-tertiary lg:block lg:flex-1">{notices.length === 0 && t("createResource.keysHere", { apply: keyHere("Mod-Enter"), validate: keyHere("Mod-Shift-Enter") })}</p>
              <div className="flex shrink-0 justify-end gap-2">
                {doneApplying ? (
                  <Button ref={focusWhenShown} size="sm" variant="primary" onClick={onClose}>{t("createResource.done")}</Button>
                ) : (
                  <>
                    <Button size="sm" onClick={requestClose}>{t("common.cancel")}</Button>
                    <Button ref={validateRef} size="sm" onClick={() => void run(true)} disabled={!canRun} aria-busy={busy === "validate" || undefined}>
                      {busy === "validate" && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
                      {busy === "validate" ? t("createResource.validating") : t("createResource.validate")}
                    </Button>
                    <Button size="sm" variant="primary" onClick={() => apply()} disabled={!canRun} aria-busy={busy === "apply" || undefined}>
                      {busy === "apply" && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
                      {busy === "apply" ? t("createResource.applying") : t("createResource.apply")}
                    </Button>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function confirmTitle(what: "discard" | "apply" | "template"): string {
  if (what === "discard") return t("createResource.discardTitle");
  if (what === "template") return t("createResource.replaceTitle");
  return t("createResource.applyProductionTitle");
}

/** An object as the YAML tab shows it, so the diff matches the editor's. */
function yamlText(obj: Record<string, unknown> | undefined): string {
  return obj ? dump(obj, { lineWidth: -1, noRefs: true }) : "";
}
