// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Text cut in the middle when it doesn't fit, so the end that tells names
 * apart stays: a pod's "notification-svc-8f7e…-kl012", a cluster's
 * "shopkube-…-us-east-1". Screen readers read the whole text once; the two
 * visible halves are for the eye. The whole text is in data-full, where
 * the lists' tooltips read it.
 */
import { memo } from "react";

import { cn } from "@/lib/utils";

/** Where a name breaks into words: "-", ".", "_", "/" and ":". */
const SEPARATOR = /[-._/:]/;

/**
 * The text's start and the end that stays in sight: the longest run of its
 * last words up to `max` characters ("-us-east-1", "-kl012"), or its last
 * `max` characters when the last word alone is longer. Short text, and text
 * of one word, isn't split.
 */
export function splitTail(text: string, max = 12): [string, string] {
  if (text.length <= max + 4) return [text, ""];
  let cut = -1;
  for (let i = text.length - 1; i > 0 && text.length - i <= max; i--) {
    if (SEPARATOR.test(text[i]!)) cut = i;
  }
  if (cut < 0) {
    if (!SEPARATOR.test(text)) return [text, ""];
    cut = text.length - max;
  }
  return [text.slice(0, cut), text.slice(cut)];
}

/**
 * The `max` for splitTail that keeps text's end apart from the ends of the
 * names it is shown among, such as the other clusters: "-staging-us-east-1"
 * where "-us-east-1" ends prod's and dev's too. Without such a name, or
 * when no longer end tells it apart, it is max.
 */
export function distinctTailMax(text: string, others: readonly string[], max = 12): number {
  const rivals = others.filter((o) => o !== text);
  if (!rivals.some((o) => o.endsWith(splitTail(text, max)[1] || text))) return max;
  for (let m = max + 1; m < text.length; m++) {
    const [, tail] = splitTail(text, m);
    if (!tail) break;
    if (!rivals.some((o) => o.endsWith(tail))) return m;
  }
  return max;
}

/**
 * Copying a selection with a name cut in the middle in it would take the
 * name twice (the screen readers' copy and the two halves) with a line
 * break between the halves, which are flex items. While the copy reads the
 * selection, those names are laid out inline without the screen readers'
 * copy (kg-mt-copying in components.css), so it takes each name once.
 */
function copyWhole(e: ClipboardEvent) {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !e.clipboardData) return;
  const range = sel.getRangeAt(0);
  const cut = [...document.querySelectorAll("[data-mt]")].some((el) => range.intersectsNode(el));
  if (!cut) return;
  const root = document.documentElement;
  root.classList.add("kg-mt-copying");
  const text = sel.toString();
  root.classList.remove("kg-mt-copying");
  e.clipboardData.setData("text/plain", text);
  e.preventDefault();
}

if (typeof document !== "undefined") document.addEventListener("copy", copyWhole);

export const MiddleTruncate = memo(function MiddleTruncate({ text, max, className }: {
  text: string;
  /** The most characters the end keeps; 12 by default. */
  max?: number;
  className?: string;
}) {
  const [head, tail] = splitTail(text, max);
  if (!tail) return <span className={cn("block truncate", className)} data-full={text}>{text}</span>;
  return (
    <span className={cn("flex min-w-0", className)} data-full={text} data-mt="">
      <span className="sr-only" data-mt-sr="">{text}</span>
      {/* Never narrower than its ellipsis, so a cut start still shows it was cut. */}
      <span aria-hidden className="min-w-3 truncate" data-mt-head="">{head}</span>
      {/* The end gives way only once the start is down to its ellipsis, and then is cut too, inside the box. */}
      <span aria-hidden className="min-w-0 shrink-[0.001] overflow-hidden text-ellipsis whitespace-pre">{tail}</span>
    </span>
  );
});
