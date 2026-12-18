// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Side-by-side YAML diff viewer for resource version and cross-cluster diffs. */
import type { DiffOnMount, Monaco } from "@monaco-editor/react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Columns2,
  Copy,
  Filter,
  Loader2,
  Maximize2,
  Minimize2,
  Rows2,
} from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { DiffEditor } from "@/components/editor/lazyMonaco";
import { Button } from "@/components/ui";
import { useCopyToClipboard } from "@/hooks/ui/useCopyToClipboard";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { selectResolvedTheme, useAppStore } from "@/stores/appStore";

/** Top-level metadata keys that are auto-generated / noisy in diffs. */
const IGNORED_METADATA_KEYS = new Set([
  "resourceVersion",
  "uid",
  "selfLink",
  "generation",
  "creationTimestamp",
  "managedFields",
  "ownerReferences",
  "finalizers",
]);

/**
 * Strip noisy metadata fields from a YAML string.
 *
 * Uses a simple line-based approach: removes lines whose key (at the
 * correct indentation level under `metadata:`) matches the ignored set,
 * including any nested block content. This avoids importing a YAML parser.
 */
function stripMetadata(yaml: string): string {
  const lines = yaml.split("\n");
  const result: string[] = [];
  let inMetadata = false;
  let metadataIndent = -1;
  let skipUntilIndent = -1;

  for (const line of lines) {
    const trimmed = line.trimStart();
    const indent = line.length - trimmed.length;

    // Detect the start of the metadata block
    if (trimmed.startsWith("metadata:")) {
      inMetadata = true;
      metadataIndent = indent;
      result.push(line);
      continue;
    }

    // If we're past the metadata block
    if (inMetadata && indent <= metadataIndent && trimmed.length > 0 && !trimmed.startsWith("#")) {
      inMetadata = false;
      metadataIndent = -1;
      skipUntilIndent = -1;
    }

    // Skip lines within a block we're removing
    if (skipUntilIndent >= 0) {
      if (indent > skipUntilIndent || trimmed.length === 0) continue;
      skipUntilIndent = -1;
    }

    // Check if this line's key should be ignored
    if (inMetadata && indent === metadataIndent + 2) {
      const keyMatch = trimmed.match(/^([\w.-]+)\s*:/);
      if (keyMatch && keyMatch[1] && IGNORED_METADATA_KEYS.has(keyMatch[1])) {
        // Mark for skipping nested content
        skipUntilIndent = indent;
        continue;
      }
    }

    result.push(line);
  }

  return result.join("\n");
}

interface DiffStats {
  additions: number;
  deletions: number;
  changes: number;
}

/**
 * Compute simple diff stats by line comparison.
 * Not a full diff algorithm - gives a quick summary for the header.
 */
function computeDiffStats(left: string, right: string): DiffStats {
  const leftLines = left.split("\n");
  const rightLines = right.split("\n");
  const leftSet = new Set(leftLines);
  const rightSet = new Set(rightLines);

  let additions = 0;
  let deletions = 0;

  for (const line of rightLines) {
    if (line.trim() && !leftSet.has(line)) additions++;
  }
  for (const line of leftLines) {
    if (line.trim() && !rightSet.has(line)) deletions++;
  }

  // "changes" approximated as the minimum of additions and deletions
  // (modified lines appear as both a deletion and an addition).
  const changes = Math.min(additions, deletions);

  return {
    additions: additions - changes,
    deletions: deletions - changes,
    changes,
  };
}

interface ResourceDiffViewerProps {
  /** YAML content for the left pane. */
  leftYaml: string;
  /** YAML content for the right pane. */
  rightYaml: string;
  /** Human-readable label for the left pane (e.g., "cluster-a / nginx"). */
  leftLabel?: string;
  /** Human-readable label for the right pane. */
  rightLabel?: string;
  /** Show a loading skeleton while content is being fetched. */
  loading?: boolean;
  /**
   * Additional CSS classes for the outer container. The editor fills what
   * the container leaves under the toolbar, so a height here sets the
   * diff's; without one it is as tall as the YAML editor on a detail page.
   */
  className?: string;
}

/** Register KubeGlass dark & light themes (idempotent). */
function defineThemes(monaco: Monaco) {
  // Standard themes (subtle diff backgrounds)
  monaco.editor.defineTheme("kubeglass-diff-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "comment", foreground: "8291a7", fontStyle: "italic" },
      { token: "string", foreground: "22d3ee" },
      { token: "number", foreground: "c084fc" },
      { token: "keyword", foreground: "06b6d4" },
    ],
    colors: {
      "editor.background": "#0f172a",
      "editor.foreground": "#e2e8f0",
      "editorLineNumber.foreground": "#8291a7",
      "diffEditor.insertedTextBackground": "#22c55e18",
      "diffEditor.removedTextBackground": "#ef444418",
      "scrollbar.shadow": "#00000000",
    },
  });

  monaco.editor.defineTheme("kubeglass-diff-light", {
    base: "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: "64748b", fontStyle: "italic" },
      { token: "string", foreground: "0f766e" },
      { token: "number", foreground: "7c3aed" },
      { token: "keyword", foreground: "0e7490" },
    ],
    colors: {
      "editor.background": "#ffffff",
      "editor.foreground": "#1e293b",
      "editorLineNumber.foreground": "#64748b",
      "diffEditor.insertedTextBackground": "#22c55e18",
      "diffEditor.removedTextBackground": "#ef444418",
      "scrollbar.shadow": "#00000000",
    },
  });

  // Enhanced themes (stronger diff backgrounds + gutter borders)
  monaco.editor.defineTheme("kubeglass-diff-dark-enhanced", {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "comment", foreground: "8291a7", fontStyle: "italic" },
      { token: "string", foreground: "22d3ee" },
      { token: "number", foreground: "c084fc" },
      { token: "keyword", foreground: "06b6d4" },
    ],
    colors: {
      "editor.background": "#0f172a",
      "editor.foreground": "#e2e8f0",
      "editorLineNumber.foreground": "#8291a7",
      "diffEditor.insertedTextBackground": "#22c55e28",
      "diffEditor.removedTextBackground": "#ef444428",
      "diffEditor.insertedLineBackground": "#22c55e10",
      "diffEditor.removedLineBackground": "#ef444410",
      "diffEditorGutter.insertedLineBackground": "#22c55e40",
      "diffEditorGutter.removedLineBackground": "#ef444440",
      "scrollbar.shadow": "#00000000",
    },
  });

  monaco.editor.defineTheme("kubeglass-diff-light-enhanced", {
    base: "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: "64748b", fontStyle: "italic" },
      { token: "string", foreground: "0f766e" },
      { token: "number", foreground: "7c3aed" },
      { token: "keyword", foreground: "0e7490" },
    ],
    colors: {
      "editor.background": "#ffffff",
      "editor.foreground": "#1e293b",
      "editorLineNumber.foreground": "#64748b",
      "diffEditor.insertedTextBackground": "#22c55e28",
      "diffEditor.removedTextBackground": "#ef444428",
      "diffEditor.insertedLineBackground": "#22c55e0d",
      "diffEditor.removedLineBackground": "#ef44440d",
      "diffEditorGutter.insertedLineBackground": "#22c55e30",
      "diffEditorGutter.removedLineBackground": "#ef444430",
      "scrollbar.shadow": "#00000000",
    },
  });
}

/**
 * ResourceDiffViewer - side-by-side or inline YAML diff comparison.
 *
 * Uses the Monaco DiffEditor for syntax-highlighted difference viewing.
 * Supports metadata stripping, navigation between changes, and full-screen.
 */
export function ResourceDiffViewer({
  leftYaml,
  rightYaml,
  leftLabel = t("diffViewer.original"),
  rightLabel = t("diffViewer.modified"),
  loading = false,
  className,
}: ResourceDiffViewerProps) {
  const theme = useAppStore(selectResolvedTheme);
  const diffEnhanced = useAppStore((s) => s.diffEnhancedIndicators);
  const monacoTheme = theme === "dark"
    ? (diffEnhanced ? "kubeglass-diff-dark-enhanced" : "kubeglass-diff-dark")
    : (diffEnhanced ? "kubeglass-diff-light-enhanced" : "kubeglass-diff-light");

  const [inline, setInline] = useState(false);
  const [ignoreMetadata, setIgnoreMetadata] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const fullscreenToggle = useRef<HTMLButtonElement>(null);
  const wasFullscreen = useRef(false);
  const { copied: copiedLeft, copy: copyLeft } = useCopyToClipboard(1500);
  const { copied: copiedRight, copy: copyRight } = useCopyToClipboard(1500);

  /**
   * Ref to the Monaco DiffEditor instance for change navigation.
   *
   * Monaco's `IStandaloneDiffEditor` is not re-exported by
   * @monaco-editor/react, so we declare only the subset of the API
   * we actually use - keeping the ref strongly typed without pulling
   * in the full monaco-editor type surface.
   */
  const diffEditorRef = useRef<{
    getLineChanges: () => Array<{ modifiedStartLineNumber: number; modifiedEndLineNumber: number }> | null;
    getModifiedEditor: () => { getPosition: () => { lineNumber: number } | null; revealLineInCenter: (line: number) => void; setPosition: (pos: { lineNumber: number; column: number }) => void };
  } | null>(null);

  // The wrapper disposes the two texts before the diff editor that shows
  // them, and Monaco throws for that; they go once the editor is gone (as
  // in YamlDiff).
  const modelRef = useRef<ReturnType<Parameters<DiffOnMount>[0]["getModel"]>>(null);
  useEffect(() => () => {
    const m = modelRef.current;
    if (m) setTimeout(() => { m.original.dispose(); m.modified.dispose(); });
  }, []);

  // Full screen moves the view to the body, above the top bar and any
  // dialog, so its toggle is a new button that keeps the focus. Escape
  // leaves it before the page or dialog under it reads the key.
  useEffect(() => {
    if (fullscreen !== wasFullscreen.current) fullscreenToggle.current?.focus();
    wasFullscreen.current = fullscreen;
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setFullscreen(false);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [fullscreen]);

  const processedLeft = useMemo(
    () => (ignoreMetadata ? stripMetadata(leftYaml) : leftYaml),
    [leftYaml, ignoreMetadata]
  );
  const processedRight = useMemo(
    () => (ignoreMetadata ? stripMetadata(rightYaml) : rightYaml),
    [rightYaml, ignoreMetadata]
  );

  const stats = useMemo(
    () => computeDiffStats(processedLeft, processedRight),
    [processedLeft, processedRight]
  );

  const navigateChange = useCallback(
    (direction: "next" | "prev") => {
      const editor = diffEditorRef.current;
      if (!editor) return;
      const changes = editor.getLineChanges();
      if (!changes || changes.length === 0) return;

      const currentLine = editor.getModifiedEditor().getPosition()?.lineNumber ?? 1;
      let target: number | undefined;

      if (direction === "next") {
        for (const change of changes) {
          const line = change.modifiedStartLineNumber;
          if (line > currentLine) {
            target = line;
            break;
          }
        }
        // Wrap around
        if (target === undefined) target = changes[0]?.modifiedStartLineNumber;
      } else {
        for (let i = changes.length - 1; i >= 0; i--) {
          const line = changes[i]?.modifiedStartLineNumber;
          if (line != null && line < currentLine) {
            target = line;
            break;
          }
        }
        // Wrap around
        if (target === undefined) target = changes[changes.length - 1]?.modifiedStartLineNumber;
      }

      if (target !== undefined) {
        editor.getModifiedEditor().revealLineInCenter(target);
        editor.getModifiedEditor().setPosition({ lineNumber: target, column: 1 });
      }
    },
    []
  );

  if (loading) {
    return (
      <div
        className={cn("flex items-center justify-center h-64 kg-card-flat", className)}
        role="status"
        aria-label={t("diffViewer.loadingDiffViewer")}
      >
        <Loader2 className="w-6 h-6 animate-spin text-accent" aria-hidden="true" />
        <span className="sr-only">{t("diffViewer.loadingDiffView")}</span>
      </div>
    );
  }

  const view = (
    <div
      className={cn(
        "flex h-[clamp(400px,60vh,800px)] flex-col overflow-hidden kg-card-flat",
        className,
        // After the caller's classes, so its height doesn't cut the full-screen view short.
        fullscreen && "fixed inset-0 z-[60] h-auto min-h-0 rounded-none",
      )}
      role="region"
      aria-label={t("diffViewer.resourceDiffViewer")}
    >
      {/* Header / Toolbar */}
      <div className="flex items-center justify-between gap-2 px-4 py-2 border-b border-border shrink-0 flex-wrap">
        {/* Labels */}
        <div className="flex items-center gap-3 min-w-0 text-xs">
          <span className="font-medium text-status-error truncate" title={leftLabel}>
            {leftLabel}
          </span>
          <span className="text-content-tertiary">{t("diffViewer.vs")}</span>
          <span className="font-medium text-status-success truncate" title={rightLabel}>
            {rightLabel}
          </span>
        </div>

        {/* Diff stats */}
        <div className="flex items-center gap-3 text-xs">
          {stats.additions > 0 && (
            <span className="text-status-success">+{stats.additions}</span>
          )}
          {stats.deletions > 0 && (
            <span className="text-status-error">−{stats.deletions}</span>
          )}
          {stats.changes > 0 && (
            <span className="text-status-warning">~{stats.changes}</span>
          )}
          {stats.additions === 0 && stats.deletions === 0 && stats.changes === 0 && (
            <span className="text-content-tertiary">{t("diffViewer.noDifferences")}</span>
          )}
        </div>

        {/* Actions */}
        <div className="flex items-center gap-1">
          {/* Prev / Next change */}
          <Button
            aria-label={t("diffViewer.previousChange")}
            onClick={() => navigateChange("prev")}
            size="xs"
            className="p-1.5"
          >
            <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
          </Button>
          <Button
            aria-label={t("diffViewer.nextChange")}
            onClick={() => navigateChange("next")}
            size="xs"
            className="p-1.5"
          >
            <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
          </Button>

          <div className="w-px h-4 bg-border mx-1" aria-hidden="true" />

          {/* Inline / Side-by-side toggle */}
          <Button
            aria-label={inline ? t("diffViewer.switchToSideBy") : t("diffViewer.switchToInlineView")}
            aria-pressed={inline}
            onClick={() => setInline((i) => !i)}
            size="xs"
            className={cn("p-1.5", inline && "bg-accent/10 text-accent")}
          >
            {inline ? (
              <Rows2 className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <Columns2 className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </Button>

          {/* Ignore metadata toggle */}
          <Button
            aria-label={ignoreMetadata ? t("diffViewer.showMetadataFields") : t("diffViewer.hideMetadataFields")}
            aria-pressed={ignoreMetadata}
            onClick={() => setIgnoreMetadata((m) => !m)}
            size="xs"
            className={cn("p-1.5", ignoreMetadata && "bg-accent/10 text-accent")}
            title={t("diffViewer.ignoreNoisyMetadataFields")}
          >
            <Filter className="w-3.5 h-3.5" aria-hidden="true" />
          </Button>

          <div className="w-px h-4 bg-border mx-1" aria-hidden="true" />

          {/* Copy left */}
          <Button
            aria-label={copiedLeft ? t("diffViewer.copiedLeftContent") : t("diffViewer.copyLeftContent")}
            onClick={() => void copyLeft(processedLeft)}
            size="xs"
            className="p-1.5"
          >
            {copiedLeft ? (
              <Check className="w-3.5 h-3.5 text-status-success" aria-hidden="true" />
            ) : (
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </Button>

          {/* Copy right */}
          <Button
            aria-label={copiedRight ? t("diffViewer.copiedRightContent") : t("diffViewer.copyRightContent")}
            onClick={() => void copyRight(processedRight)}
            size="xs"
            className="p-1.5"
          >
            {copiedRight ? (
              <Check className="w-3.5 h-3.5 text-status-success" aria-hidden="true" />
            ) : (
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </Button>

          <div className="w-px h-4 bg-border mx-1" aria-hidden="true" />

          {/* Full-screen toggle */}
          <Button
            ref={fullscreenToggle}
            aria-label={fullscreen ? t("diffViewer.exitFullScreen") : t("diffViewer.enterFullScreen")}
            onClick={() => setFullscreen((f) => !f)}
            size="xs"
            className="p-1.5"
          >
            {fullscreen ? (
              <Minimize2 className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </Button>
        </div>
      </div>

      {/* Diff Editor */}
      <div className="min-h-0 flex-1 overflow-hidden">
        <Suspense
          fallback={
            <div className="flex items-center justify-center h-full" role="status">
              <Loader2 className="w-5 h-5 animate-spin text-accent" aria-hidden="true" />
              <span className="sr-only">{t("diffViewer.loadingDiffEditor")}</span>
            </div>
          }
        >
          <DiffEditor
            height="100%"
            language="yaml"
            theme={monacoTheme}
            original={processedLeft}
            modified={processedRight}
            options={{
              readOnly: true,
              renderSideBySide: !inline,
              fontSize: 13,
              fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
              minimap: { enabled: false },
              lineNumbers: "on",
              scrollBeyondLastLine: false,
              wordWrap: "on",
              padding: { top: 12 },
              ignoreTrimWhitespace: true,
              renderIndicators: true,
              originalEditable: false,
            }}
            beforeMount={(monaco) => {
              defineThemes(monaco);
            }}
            keepCurrentOriginalModel
            keepCurrentModifiedModel
            onMount={(editor) => {
              diffEditorRef.current = editor;
              modelRef.current = editor.getModel();
            }}
          />
        </Suspense>
      </div>
    </div>
  );
  return fullscreen ? createPortal(view, document.body) : view;
}
