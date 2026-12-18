// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Copying to the clipboard. Browsers give navigator.clipboard only to
 * secure contexts (HTTPS, localhost), so a page served over plain HTTP at
 * another name, such as an Ingress without TLS or a LAN address, has none;
 * there a hidden textarea and document.execCommand("copy") copy, which
 * browsers still allow in a click or key handler.
 */

/** A copy neither way could make. Callers say so (resourceList.copyFailed or their own words). */
export class CopyFailedError extends Error {
  constructor() {
    super("the browser didn't copy the text");
    this.name = "CopyFailedError";
  }
}

/** Copies text, and rejects with CopyFailedError when it couldn't. */
export async function writeClipboard(text: string): Promise<void> {
  const clipboard = (navigator as { clipboard?: Clipboard }).clipboard;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return;
    } catch {
      // Refused (a permission, a document without focus): try the other way.
    }
  }
  if (!copyWithTextarea(text)) throw new CopyFailedError();
}

/**
 * Copies text still being made, from a click. A browser lets a page copy
 * only just after a click (Safari's permission ends at the first await),
 * so where it can the clipboard gets the text's promise at once, as a
 * ClipboardItem; elsewhere the text is copied once it is ready. Rejects as
 * the text does, or with CopyFailedError.
 */
export async function writeClipboardWhenReady(text: Promise<string>): Promise<void> {
  const clipboard = (navigator as { clipboard?: Clipboard }).clipboard;
  if (clipboard?.write && typeof ClipboardItem !== "undefined") {
    try {
      await clipboard.write([new ClipboardItem({ "text/plain": text.then((s) => new Blob([s], { type: "text/plain" })) })]);
      return;
    } catch {
      // Refused, or the text failed: the text says which below.
    }
  }
  await writeClipboard(await text);
}

/** Copies text through a hidden, selected textarea; reports whether the browser did. */
function copyWithTextarea(text: string): boolean {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only way to copy outside a secure context
  if (typeof document.execCommand !== "function") return false;
  const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.setAttribute("aria-hidden", "true");
  field.style.position = "fixed";
  field.style.top = "0";
  field.style.left = "0";
  field.style.opacity = "0";
  field.style.pointerEvents = "none";
  document.body.append(field);
  field.focus();
  field.select();
  let ok: boolean;
  try {
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only way to copy outside a secure context
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  field.remove();
  before?.focus({ preventScroll: true });
  return ok;
}
