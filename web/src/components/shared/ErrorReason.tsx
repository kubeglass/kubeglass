// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Why Kubernetes refused a request, in its own words ("cannot unmarshal
 * string into Go struct field DeploymentSpec.spec.replicas of type
 * int32"): the first line, and the rest when asked for.
 */
import { useState } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";

/** A first line longer than this is cut to three lines until it is opened. */
const LONG_LINE = 240;

export function ErrorReason({ text, className }: { text: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const trimmed = text.trim();
  const newline = trimmed.indexOf("\n");
  const first = newline < 0 ? trimmed : trimmed.slice(0, newline);
  const long = first.length > LONG_LINE;
  const more = newline >= 0 || long;
  return (
    <div className={cn("min-w-0 font-mono text-xs text-content-secondary", className)}>
      <p className={cn("break-words", open ? "whitespace-pre-wrap" : long && "line-clamp-3")}>{open ? trimmed : first}</p>
      {more && (
        <button
          type="button"
          className="mt-0.5 font-sans text-xs text-accent underline-offset-2 hover:underline focus-visible:underline"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? t("errorReason.less") : t("errorReason.more")}
        </button>
      )}
    </div>
  );
}
