// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Option (Alt) keys in a shell on a Mac. xterm.js 6 sends Option+Left and
 * Option+Right as ESC [1;3D and ESC [1;3C, which zsh and bash don't bind
 * by default: they dropped ESC [1 and typed ";3D" into the command line.
 * Terminal.app and iTerm2 send ESC b and ESC f instead, readline's and zle's
 * backward-word and forward-word, and so does the terminal here.
 *
 * That needs no Meta key, so it holds with Option typing characters, as it
 * does by default (Option+L is @ on a German keyboard, Option+E is €).
 * Settings › Terminal › Use Option as Meta key turns on xterm's
 * macOptionIsMeta for the letter keys (Option+B, F, D and .).
 */
import { isMac } from "@/lib/utils";

/** The keys of a key press this reads. */
type Press = Pick<KeyboardEvent, "type" | "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "isComposing">;

/** What a key press sends to the shell in place of xterm's own sequence; undefined leaves it to xterm. */
export function altKeySequence(e: Press, mac: boolean = isMac): string | undefined {
  // During an input method's composition the key is the composition's.
  if (!mac || e.type !== "keydown" || e.isComposing || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return undefined;
  if (e.key === "ArrowLeft") return "\x1bb";
  if (e.key === "ArrowRight") return "\x1bf";
  return undefined;
}
