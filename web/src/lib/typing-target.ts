// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Input types that take no typed text, so single-key shortcuts still apply on them. */
const NON_TEXT_INPUTS = new Set(["button", "checkbox", "color", "file", "radio", "range", "reset", "submit"]);

/**
 * Whether a key press at target is typing: a text field, a select, an
 * editable element, the YAML editor or a terminal. Single-key shortcuts
 * (/, :, n, 1-9, ⌘Z) must leave those keys alone.
 *
 * Monaco focuses a plain div (its EditContext) rather than a textarea, and
 * xterm's helper textarea sits inside .xterm, so both are matched by their
 * container.
 */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(target.type);
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target.isContentEditable) return true;
  return !!target.closest(".monaco-editor, .xterm, [contenteditable=''], [contenteditable='true']");
}
