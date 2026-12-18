// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The Monaco build KubeGlass loads: the editor core, the YAML grammar and the
 * editing features a YAML editor needs. The core registers no features
 * (monaco-editor's full build, editor.main.js, imports all of them with every
 * language), so each one is imported here. One module, so Vite puts them in
 * one chunk with the core.
 */
import "monaco-editor/languages/definitions/yaml/register";
// The icon font of the find widget, the folding arrows and the menus.
import "monaco-editor/features/codicon/register";
// Find and replace, folding, comment toggling, multiple cursors, moving and copying lines.
import "monaco-editor/features/find/register";
import "monaco-editor/features/folding/register";
import "monaco-editor/features/comment/register";
import "monaco-editor/features/multicursor/register";
import "monaco-editor/features/linesOperations/register";
// The right-click menu, with cut, copy and paste.
import "monaco-editor/features/contextmenu/register";
import "monaco-editor/features/clipboard/register";
// Go to line, go to the next YAML mistake, and the hover that shows a mistake's message.
import "monaco-editor/features/gotoLine/register";
import "monaco-editor/features/gotoError/register";
import "monaco-editor/features/hover/register";
import "monaco-editor/features/bracketMatching/register";
import "monaco-editor/features/wordHighlighter/register";
import "monaco-editor/features/indentation/register";
import "monaco-editor/features/smartSelect/register";
import "monaco-editor/features/wordOperations/register";
import "monaco-editor/features/cursorUndo/register";
// "Cannot edit in read-only editor" when typing in a view that can't be changed.
import "monaco-editor/features/readOnlyMessage/register";
// Ctrl+M (Ctrl+Shift+M on a Mac) makes Tab move the focus instead of indenting.
import "monaco-editor/features/toggleTabFocusMode/register";
// The diff editor's keys: next and previous change, and the accessible diff viewer.
import "monaco-editor/features/diffEditor/register";

export * from "monaco-editor/editor";
