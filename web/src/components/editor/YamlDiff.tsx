// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Loader2 } from "lucide-react";
import { Suspense, useState } from "react";

import { DiffEditor } from "@/components/editor/lazyMonaco";
import { t } from "@/i18n";

import { defineKubeglassThemes, useMonacoTheme, YAML_EDITOR_OPTIONS } from "./monacoThemes";

function Comparing() {
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center gap-2 bg-surface-elevated text-sm text-content-secondary" role="status">
      <Loader2 className="size-4 animate-spin text-accent motion-reduce:animate-none" aria-hidden />
      {t("yamlEditor.comparing")}
    </div>
  );
}

/**
 * Two versions of a YAML text side by side (one above the other when
 * narrow): the YAML editor's diff of your edits, and its "What changes" of
 * the live object against what a dry run would store. It says "Comparing…"
 * until the diff is worked out, then shows the first change. It is for
 * reading: what is typed in it would reach nothing.
 */
export function YamlDiff({ original, modified }: { original: string; modified: string }) {
  const theme = useMonacoTheme();
  const [compared, setCompared] = useState(false);
  return (
    <div className="relative h-full">
      {!compared && <Comparing />}
      <Suspense fallback={null}>
        <DiffEditor
          height="100%"
          language="yaml"
          theme={theme}
          original={original}
          modified={modified}
          options={{ ...YAML_EDITOR_OPTIONS, readOnly: true }}
          beforeMount={defineKubeglassThemes}
          onMount={(editor) => {
            // The diff is worked out off the main thread; once it is, the
            // first change comes into view.
            const showFirst = () => {
              const changes = editor.getLineChanges();
              if (!changes) return false;
              setCompared(true);
              const first = changes[0];
              if (first) {
                const line = Math.max(1, first.modifiedStartLineNumber || first.modifiedEndLineNumber || 1);
                const side = editor.getModifiedEditor();
                side.revealLineInCenter(line);
                side.setPosition({ lineNumber: line, column: 1 });
              }
              return true;
            };
            if (showFirst()) return;
            const sub = editor.onDidUpdateDiff(() => { if (showFirst()) sub.dispose(); });
          }}
        />
      </Suspense>
    </div>
  );
}
