// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Kbd } from "@/components/ui";
import { t } from "@/i18n";
import { HOLDS_NO_CHANGE } from "@/lib/key-scope";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

// The palette's layout, shared with CommandPalette so the box below looks like its top.
export const PALETTE_ROOT = "fixed inset-0 z-50 flex items-start justify-center pt-[4vh] sm:pt-[15vh] px-3 sm:px-0";
export const PALETTE_BACKDROP = "absolute inset-0 bg-black/50 backdrop-blur-sm";
export const PALETTE_FRAME = "relative w-full max-w-xl rounded-2xl overflow-hidden bg-surface-elevated backdrop-blur-2xl border border-border shadow-dropdown flex flex-col";
export const PALETTE_INPUT_ROW = "flex items-center gap-3 px-4 border-b border-border";
export const PALETTE_INPUT = "w-full py-4 bg-transparent text-sm text-content placeholder:text-content-tertiary focus-visible:outline-none";

/** What the loading box had when the palette's code arrived. */
export interface PaletteHandoff {
  /**
   * The text typed so far. While an IME composition is under way, the text
   * from before it: its commit comes to the palette's box, once.
   */
  text: string;
  /** What had the focus before the box opened; it gets the focus back when the palette closes. */
  opener: HTMLElement | null;
}

let handoff: PaletteHandoff | null = null;

/** Read by the palette as it mounts, which starts from it and then clears it. */
export const paletteHandoff = {
  get: (): PaletteHandoff | null => handoff,
  set: (next: PaletteHandoff | null) => {
    handoff = next;
  },
};

/** What has the focus, unless that is nothing (the page itself). */
export function focusedElement(): HTMLElement | null {
  const el = document.activeElement;
  return el instanceof HTMLElement && el !== document.body ? el : null;
}

/**
 * The palette's search box while its code loads, on a ⌘K soon after the
 * page opened (the code loads a second after the first page). It takes the
 * keys typed at once, which would otherwise go to the page (n opens the
 * namespace picker, d on a pod's page its Describe view), and hands its text
 * to the palette when the code arrives.
 */
export function PaletteLoading() {
  const open = useAppStore((s) => s.commandPaletteOpen);
  const initialSearch = useAppStore((s) => s.commandPaletteInitialSearch);
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const [text, setText] = useState(initialSearch);
  const inputRef = useRef<HTMLInputElement>(null);
  // The text before an IME composition under way, which isn't typed yet.
  const composedFrom = useRef<string | null>(null);
  // Each key as it comes: one can reach the box after the palette's first render
  // read text, and the palette reads it again once it is on screen.
  const handOver = (input: HTMLInputElement) => paletteHandoff.set({
    text: composedFrom.current ?? input.value, opener,
  });
  // Read while rendering: once the box is drawn it has the focus.
  const [opener, setOpener] = useState(() => (open ? focusedElement() : null));
  const opening = open ? `open:${initialSearch}` : "closed";
  const [shown, setShown] = useState(opening);
  if (opening !== shown) {
    setShown(opening);
    if (open) {
      setText(initialSearch);
      setOpener(focusedElement());
    }
  }

  // What it opened with, and then each key as it comes (onChange below), not a render later.
  useEffect(() => {
    paletteHandoff.set(open ? { text: inputRef.current?.value ?? initialSearch, opener } : null);
  }, [open, opener, initialSearch]);
  useEffect(() => {
    if (!open && opener?.isConnected) opener.focus();
  }, [open, opener]);

  if (!open) return null;
  return (
    <div className={PALETTE_ROOT} role="dialog" aria-modal="true" aria-label={t("palette.label")} {...{ [HOLDS_NO_CHANGE]: "" }}>
      <div className={cn(PALETTE_BACKDROP, "animate-fade-in")} aria-hidden="true" onClick={() => setOpen(false)} />
      <div className={cn(PALETTE_FRAME, "animate-slide-down")}>
        <div className={PALETTE_INPUT_ROW}>
          <Loader2 className="w-5 h-5 text-accent animate-spin shrink-0" aria-hidden />
          {/* The palette's box, where the keys typed after ⌘K go; a plain text box until the list comes with the palette. */}
          {/* eslint-disable jsx-a11y/no-autofocus */}
          <input
            type="text"
            data-palette-input=""
            aria-label={t("palette.label")}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            ref={inputRef}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              handOver(e.target);
            }}
            onCompositionStart={(e) => {
              composedFrom.current = e.currentTarget.value;
              handOver(e.currentTarget);
            }}
            onCompositionEnd={(e) => {
              composedFrom.current = null;
              handOver(e.currentTarget);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                setOpen(false);
              }
              // Nothing to pick or move to yet; Tab stays in the box, as in the palette.
              if (e.key === "Enter" || e.key === "Tab") e.preventDefault();
            }}
            placeholder={t("palette.placeholder.default")}
            className={PALETTE_INPUT}
            autoFocus
          />
          {/* eslint-enable jsx-a11y/no-autofocus */}
          <Kbd className="shrink-0 text-content-tertiary pointer-coarse:hidden">{/* i18n-ignore */}ESC</Kbd>
        </div>
        <p className="sr-only" role="status">{t("common.loading")}</p>
      </div>
    </div>
  );
}
