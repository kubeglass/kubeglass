// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it, vi } from "vitest";

// Each feature module registers itself when imported; the mocks record that.
const { loaded, feature } = vi.hoisted(() => {
  const loaded = new Set<string>();
  const feature = (name: string) => () => {
    loaded.add(name);
    return {};
  };
  return { loaded, feature };
});

vi.mock("@monaco-editor/react", () => ({ loader: { config: vi.fn() } }));
vi.mock("monaco-editor/editor", () => ({ editor: {} }));
vi.mock("monaco-editor/editor/editor.worker.js?worker", () => ({ default: class {} }));
vi.mock("monaco-editor/languages/definitions/yaml/register", feature("yaml"));
vi.mock("monaco-editor/features/codicon/register", feature("codicon"));
vi.mock("monaco-editor/features/find/register", feature("find"));
vi.mock("monaco-editor/features/folding/register", feature("folding"));
vi.mock("monaco-editor/features/comment/register", feature("comment"));
vi.mock("monaco-editor/features/multicursor/register", feature("multicursor"));
vi.mock("monaco-editor/features/linesOperations/register", feature("linesOperations"));
vi.mock("monaco-editor/features/contextmenu/register", feature("contextmenu"));
vi.mock("monaco-editor/features/clipboard/register", feature("clipboard"));
vi.mock("monaco-editor/features/gotoLine/register", feature("gotoLine"));
vi.mock("monaco-editor/features/gotoError/register", feature("gotoError"));
vi.mock("monaco-editor/features/hover/register", feature("hover"));
vi.mock("monaco-editor/features/bracketMatching/register", feature("bracketMatching"));
vi.mock("monaco-editor/features/wordHighlighter/register", feature("wordHighlighter"));
vi.mock("monaco-editor/features/indentation/register", feature("indentation"));
vi.mock("monaco-editor/features/smartSelect/register", feature("smartSelect"));
vi.mock("monaco-editor/features/wordOperations/register", feature("wordOperations"));
vi.mock("monaco-editor/features/cursorUndo/register", feature("cursorUndo"));
vi.mock("monaco-editor/features/readOnlyMessage/register", feature("readOnlyMessage"));
vi.mock("monaco-editor/features/diffEditor/register", feature("diffEditor"));

describe("ensureMonacoSetup", () => {
  it("loads the YAML grammar and the editing features, not only the editor core", async () => {
    const { ensureMonacoSetup } = await import("@/lib/monaco-setup");
    await ensureMonacoSetup();
    // Find and replace, comment toggling, folding, the context menu and its
    // icons, and the hover that shows a YAML mistake's message.
    for (const name of ["yaml", "codicon", "find", "comment", "folding", "multicursor", "linesOperations", "contextmenu", "clipboard", "gotoLine", "hover"]) {
      expect(loaded, name).toContain(name);
    }
  });
});
