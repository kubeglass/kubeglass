// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A Helm values file in Monaco, with YAML errors marked as you type, or a
 * manifest to read (validate off). Fills its parent.
 */
import { type ComponentProps, Suspense, useEffect, useRef, useState } from "react";

import { HINT_PADDING, useEditorKeys } from "@/components/editor/editorKeys";
import { MonacoEditor } from "@/components/editor/lazyMonaco";
import { defineKubeglassThemes, useMonacoTheme, YAML_EDITOR_OPTIONS } from "@/components/editor/monacoThemes";
import { t } from "@/i18n";
import { parseValues } from "@/lib/helm-values";

type OnMount = NonNullable<ComponentProps<typeof MonacoEditor>["onMount"]>;
type Editor = Parameters<OnMount>[0];
type Monaco = Parameters<OnMount>[1];

export function ValuesEditor({ value, onChange, readOnly = false, validate = true, label }: {
  value: string;
  onChange?: (v: string) => void;
  readOnly?: boolean;
  /** Mark text that isn't a values file. */
  validate?: boolean;
  /** What the text is, for screen readers. */
  label: string;
}) {
  const theme = useMonacoTheme();
  const editorRef = useRef<{ editor: Editor; monaco: Monaco } | null>(null);
  const [ready, setReady] = useState(false);
  const editorKeys = useEditorKeys();

  useEffect(() => {
    const m = editorRef.current;
    const model = m?.editor.getModel();
    if (!m || !model || !validate) return;
    const id = setTimeout(() => {
      const parsed = parseValues(value);
      const line = parsed.error ? Math.min(parsed.line ?? 1, model.getLineCount()) : 1;
      m.monaco.editor.setModelMarkers(model, "helm-values", parsed.error ? [{
        severity: m.monaco.MarkerSeverity.Error,
        message: parsed.error,
        startLineNumber: line,
        startColumn: parsed.column ?? 1,
        endLineNumber: line,
        endColumn: model.getLineMaxColumn(line),
      }] : []);
    }, 300);
    return () => clearTimeout(id);
  }, [value, ready, validate]);

  return (
    <div className="relative h-full min-h-[12rem]">
      <Suspense fallback={<div className="flex h-full items-center justify-center text-xs text-content-tertiary">{t("createResource.loadingEditor")}</div>}>
        <div className="absolute inset-0">
          <MonacoEditor
            height="100%"
            language="yaml"
            theme={theme}
            value={value}
            onChange={(v) => onChange?.(v ?? "")}
            options={{
              ...YAML_EDITOR_OPTIONS,
              readOnly,
              automaticLayout: true,
              renderLineHighlight: "line",
              guides: { indentation: true },
              tabSize: 2,
              ariaLabel: label,
              padding: { ...YAML_EDITOR_OPTIONS.padding, bottom: HINT_PADDING },
            }}
            beforeMount={defineKubeglassThemes}
            onMount={(editor, monaco) => {
              editorRef.current = { editor, monaco };
              editorKeys.mount(editor, monaco);
              setReady(true);
            }}
          />
        </div>
      </Suspense>
      {editorKeys.hint}
    </div>
  );
}
