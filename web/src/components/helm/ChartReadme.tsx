// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A chart's README as plain text, its Markdown headings in bold. Nothing in
 * it is interpreted as HTML, so a chart can't put markup or scripts on the
 * page.
 */
import { Fragment, useMemo } from "react";

import { t } from "@/i18n";

export interface ReadmeLine {
  text: string;
  /** 1 to 6 for a Markdown heading. */
  heading?: number;
}

/** The README's lines, headings found outside fenced code blocks. */
export function readmeLines(text: string): ReadmeLine[] {
  let fenced = false;
  return text.replace(/\r\n?/g, "\n").split("\n").map((line) => {
    if (/^\s{0,3}(```|~~~)/.test(line)) {
      fenced = !fenced;
      return { text: line };
    }
    const m = fenced ? null : /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    return m ? { text: m[2]!, heading: m[1]!.length } : { text: line };
  });
}

export function ChartReadme({ text, name, truncated }: { text: string; name?: string; truncated?: boolean }) {
  const lines = useMemo(() => readmeLines(text), [text]);
  if (!text.trim()) {
    return <p className="p-4 text-sm text-content-tertiary">{t("helmReadme.none")}</p>;
  }
  return (
    <div className="p-4">
      {name && <p className="mb-2 font-mono text-xs text-content-tertiary">{name}</p>}
      <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-content-secondary">
        {lines.map((l, i) => (
          <Fragment key={i}>
            {l.heading
              ? <span role="heading" aria-level={l.heading} className="font-semibold text-content">{l.text}</span>
              : l.text}
            {"\n"}
          </Fragment>
        ))}
      </pre>
      {truncated && <p className="mt-3 text-xs text-content-tertiary">{t("helmReadme.truncated")}</p>}
    </div>
  );
}
