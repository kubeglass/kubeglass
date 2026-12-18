// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A cell's text cut off at its edge (CSS truncate) could be read nowhere: a
 * node's name in the Pods list, a StorageClass's binding mode, an HPA's
 * targets. Under the pointer, cut text gets its whole text as its title,
 * and loses that title once it fits again. Text with a title, a tooltip or
 * a whole-name copy of its own (MiddleTruncate's data-full) keeps those.
 */
const OURS = "data-cut-title";

export function titleIfCut(target: EventTarget | null, within: Element): void {
  const el = target instanceof Element ? target.closest<HTMLElement>(".truncate") : null;
  if (!el || !within.contains(el)) return;
  const ours = el.hasAttribute(OURS);
  if (!ours && el.closest("[title], [data-full], [data-tooltip-trigger]")) return;
  const cut = el.scrollWidth > el.clientWidth + 1;
  const text = el.textContent?.replace(/\s+/g, " ").trim() ?? "";
  if (cut && text) {
    el.setAttribute("title", text);
    el.setAttribute(OURS, "");
  } else if (ours) {
    el.removeAttribute("title");
    el.removeAttribute(OURS);
  }
}
