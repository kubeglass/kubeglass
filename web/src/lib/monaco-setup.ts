// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Points `@monaco-editor/react` at the bundled `monaco-editor` package instead
 * of its default CDN (which the Content-Security-Policy blocks), and registers
 * the web workers Monaco needs. Await `ensureMonacoSetup()` before rendering an
 * editor; concurrent callers share the same setup.
 *
 * KubeGlass only needs YAML highlighting, so it loads the editor core and the
 * YAML grammar instead of every language Monaco ships (which would add ~9 MB
 * of language workers to the binary). lib/monaco-editor.ts lists what it loads.
 */
let setup: Promise<void> | undefined;

export function ensureMonacoSetup(): Promise<void> {
  setup ??= configure();
  return setup;
}

async function configure(): Promise<void> {
  const [{ loader }, monaco, { default: EditorWorker }] = await Promise.all([
    import("@monaco-editor/react"),
    import("@/lib/monaco-editor"),
    import("monaco-editor/editor/editor.worker.js?worker"),
  ]);

  self.MonacoEnvironment = { getWorker: () => new EditorWorker() };

  loader.config({ monaco });
}
