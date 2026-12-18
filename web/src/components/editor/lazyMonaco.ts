// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import type { DiffEditorProps, DiffOnMount } from "@monaco-editor/react";
import { createElement, lazy, useEffect, useRef } from "react";

import { ensureMonacoSetup } from "@/lib/monaco-setup";

type DiffModel = ReturnType<Parameters<DiffOnMount>[0]["getModel"]>;

// Monaco is several megabytes, so it loads only when an editor is first shown.
// Render these inside <Suspense>.
export const MonacoEditor = lazy(async () => {
  await ensureMonacoSetup();
  const { default: Editor } = await import("@monaco-editor/react");
  return { default: Editor };
});

/**
 * The wrapper disposes the two texts before the diff editor that shows
 * them, and Monaco throws "TextModel got disposed before DiffEditorWidget
 * model got reset" whenever a diff closes. Every diff keeps its texts and
 * disposes them once the editor is gone.
 */
export const DiffEditor = lazy(async () => {
  await ensureMonacoSetup();
  const { DiffEditor: Diff } = await import("@monaco-editor/react");
  function SafeDiffEditor({ onMount, ...props }: DiffEditorProps) {
    const model = useRef<DiffModel>(null);
    useEffect(() => () => {
      const m = model.current;
      if (m) setTimeout(() => { m.original.dispose(); m.modified.dispose(); });
    }, []);
    return createElement(Diff, {
      ...props,
      keepCurrentOriginalModel: true,
      keepCurrentModifiedModel: true,
      onMount: (editor, monaco) => {
        model.current = editor.getModel();
        onMount?.(editor, monaco);
      },
    });
  }
  return { default: SafeDiffEditor };
});
