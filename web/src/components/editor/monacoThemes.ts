// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** KubeGlass's Monaco themes and the options its YAML editors share. */
import type { Monaco } from "@monaco-editor/react";

import { selectResolvedTheme, useAppStore } from "@/stores/appStore";

/** The theme name for the app's light or dark mode; define it with defineKubeglassThemes. */
export function useMonacoTheme(): string {
  return useAppStore(selectResolvedTheme) === "dark" ? "kubeglass-dark" : "kubeglass-light";
}

/** Options every YAML editor and diff uses. */
export const YAML_EDITOR_OPTIONS = {
  fontSize: 13,
  fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
  minimap: { enabled: false },
  lineNumbers: "on",
  scrollBeyondLastLine: false,
  wordWrap: "on",
  padding: { top: 12 },
} as const;

/** Registers the light and dark themes; call it in beforeMount. */
export function defineKubeglassThemes(monaco: Monaco) {
  monaco.editor.defineTheme("kubeglass-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "comment", foreground: "8291a7", fontStyle: "italic" },
      { token: "string", foreground: "22d3ee" },
      { token: "number", foreground: "c084fc" },
      { token: "keyword", foreground: "06b6d4" },
      { token: "type", foreground: "c084fc" },
    ],
    colors: {
      "editor.background": "#0f172a",
      "editor.foreground": "#e2e8f0",
      "editorLineNumber.foreground": "#8291a7",
      "editorLineNumber.activeForeground": "#cbd5e1",
      "editor.selectionBackground": "#06b6d433",
      "editor.lineHighlightBackground": "#1e293b50",
      "editorCursor.foreground": "#06b6d4",
      "editorWidget.background": "#1e293b",
      "editorWidget.border": "#334155",
      "input.background": "#0f172a",
      "input.border": "#334155",
      "focusBorder": "#06b6d4",
      "scrollbar.shadow": "#00000000",
      "scrollbarSlider.background": "#33415580",
      "scrollbarSlider.hoverBackground": "#47556980",
    },
  });

  monaco.editor.defineTheme("kubeglass-light", {
    base: "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: "64748b", fontStyle: "italic" },
      { token: "string", foreground: "0f766e" },
      { token: "number", foreground: "7c3aed" },
      { token: "keyword", foreground: "0e7490" },
      { token: "type", foreground: "7c3aed" },
    ],
    colors: {
      "editor.background": "#ffffff",
      "editor.foreground": "#1e293b",
      "editorLineNumber.foreground": "#64748b",
      "editorLineNumber.activeForeground": "#334155",
      "editor.selectionBackground": "#0d948833",
      "editor.lineHighlightBackground": "#f1f5f950",
      "editorCursor.foreground": "#0d9488",
      "editorWidget.background": "#f8fafc",
      "editorWidget.border": "#e2e8f0",
      "input.background": "#ffffff",
      "input.border": "#e2e8f0",
      "focusBorder": "#0d9488",
      "scrollbar.shadow": "#00000000",
      "scrollbarSlider.background": "#cbd5e180",
      "scrollbarSlider.hoverBackground": "#94a3b880",
    },
  });
}
