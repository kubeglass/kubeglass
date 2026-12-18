// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * How the keyboard leaves a Monaco editor. Tab indents, as YAML needs, so
 * Esc moves the focus on: once Monaco's own widgets (suggestions, find, a
 * hover, a selection, extra cursors) have taken their Esc, the next one
 * goes to the control after the editor, and Shift+Tab right after that
 * comes back. Monaco's Ctrl+M (Ctrl+Shift+M on a Mac) still makes Tab move
 * the focus instead. A line under the editor says so while it has the focus.
 */
import type { Monaco, OnMount } from "@monaco-editor/react";
import { useCallback, useId, useState } from "react";

import { useLatest } from "@/hooks/useLatest";
import { t } from "@/i18n";
import { keyHere } from "@/lib/extension-keys";
import { cn, isMac } from "@/lib/utils";

type Editor = Parameters<OnMount>[0];

/** Esc is Monaco's while one of these is open or set: it closes or clears them first. */
const MONACO_ESCAPES = [
  "suggestWidgetVisible",
  "findWidgetVisible",
  "editorHoverVisible",
  "markersNavigationVisible",
  "parameterHintsVisible",
  "renameInputVisible",
  "referenceSearchVisible",
  "inlineSuggestionVisible",
  "inSnippetMode",
  "editorHasMultipleSelections",
  "editorHasSelection",
];

/** When Esc leaves the editor: its text has the focus and Monaco has no use for the key. */
export const LEAVE_WHEN = ["editorTextFocus", ...MONACO_ESCAPES.map((k) => `!${k}`)].join(" && ");

const TABBABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type=hidden])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]",
].join(", ");

/** Whether the keyboard's Tab stops on el. */
function tabbable(el: HTMLElement): boolean {
  if (el.tabIndex < 0 || el.closest("[inert], [hidden]")) return false;
  return el.getClientRects().length > 0;
}

/**
 * The control after `from` in the Tab order of the dialog it is in, or of
 * the page; the first one when nothing comes after it. Elements inside
 * `from` don't count.
 */
export function nextTabbable(from: HTMLElement): HTMLElement | null {
  const scope = from.closest<HTMLElement>("[role=dialog], [role=alertdialog]") ?? from.ownerDocument.body;
  const all = [...scope.querySelectorAll<HTMLElement>(TABBABLE)].filter((el) => !from.contains(el) && tabbable(el));
  return all.find((el) => from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) ?? all[0] ?? null;
}

const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta"]);

/**
 * Binds Esc in the editor to moving the focus to `next()`, or else to the
 * control after the editor. Shift+Tab as the next key there goes back into
 * the editor, where the caret was.
 */
export function leaveOnEscape(editor: Editor, monaco: Monaco, next?: () => HTMLElement | null | undefined) {
  return editor.addAction({
    id: "kubeglass.leaveEditor",
    label: t("editorKeys.leave"),
    keybindings: [monaco.KeyCode.Escape],
    keybindingContext: LEAVE_WHEN,
    run: () => {
      const box = editor.getContainerDomNode();
      const target = next?.() ?? nextTabbable(box);
      if (!target) return;
      target.focus();
      const done = () => {
        target.removeEventListener("keydown", onKey, true);
        target.removeEventListener("blur", done);
      };
      const onKey = (e: KeyboardEvent) => {
        if (MODIFIERS.has(e.key)) return;
        done();
        if (e.key === "Tab" && e.shiftKey) {
          e.preventDefault();
          editor.focus();
        }
      };
      target.addEventListener("keydown", onKey, true);
      target.addEventListener("blur", done);
    },
  });
}

/** Monaco's own key that makes Tab move the focus: Ctrl+M, Ctrl+Shift+M on a Mac. */
export function tabFocusKey(): string {
  return keyHere(isMac ? "Ctrl-Shift-M" : "Ctrl-M");
}

/**
 * Esc leaves the editor (see leaveOnEscape), and a line under it says how
 * while it has the focus. Call mount from the editor's onMount and render
 * hint under it; next picks where Esc goes (Validate, when it can run).
 */
export function useEditorKeys(next?: () => HTMLElement | null | undefined) {
  const [focused, setFocused] = useState(false);
  const hintId = useId();
  const nextRef = useLatest(next);
  const mount = useCallback((editor: Editor, monaco: Monaco) => {
    leaveOnEscape(editor, monaco, () => nextRef.current?.());
    editor.onDidFocusEditorText(() => setFocused(true));
    editor.onDidBlurEditorText(() => setFocused(false));
    // The text box a screen reader is in reads the line too.
    editor.getDomNode()?.querySelector("textarea, [role=textbox]")?.setAttribute("aria-describedby", hintId);
  }, [hintId, nextRef]);
  const hint = <EditorKeysHint id={hintId} shown={focused} />;
  return { mount, hint, focused };
}

/**
 * "Tab indents · Esc leaves the editor · ⌃⇧M Tab moves the focus", under an
 * editor while it has the focus. Always in the page for aria-describedby;
 * hidden from sight otherwise.
 */
export function EditorKeysHint({ id, shown, className }: { id: string; shown: boolean; className?: string }) {
  return (
    <p
      id={id}
      className={cn(
        shown
          ? "pointer-events-none absolute inset-x-0 bottom-0 z-[1] truncate border-t border-border bg-surface-secondary/95 px-3 py-1 text-xs text-content-secondary"
          : "sr-only",
        className,
      )}
    >
      {t("editorKeys.hint", { toggle: tabFocusKey() })}
    </p>
  );
}

/** Room at the editor's bottom for the hint, so it never covers the last line. */
export const HINT_PADDING = 28;
