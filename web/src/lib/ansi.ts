// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * ANSI escape codes in text a program wrote for a terminal, such as a log
 * line from a container run with a TTY or FORCE_COLOR: the text without
 * them, and where its colors, bold, italics and underlines go. Only the 8
 * colors (30 to 37, and their bright 90 to 97, read as the same) are kept,
 * drawn with theme colors that stay readable on both themes;
 * backgrounds, 256 and true colors, and every other escape sequence
 * (cursor moves, titles, links) go.
 */

export type AnsiColor = "black" | "red" | "green" | "yellow" | "blue" | "magenta" | "cyan" | "white";

const COLORS: readonly AnsiColor[] = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];

/** A run of text with one style, by its offsets in the plain text. */
export interface AnsiSpan {
  start: number;
  end: number;
  color?: AnsiColor;
  bold?: true;
  italic?: true;
  underline?: true;
}

type Style = Omit<AnsiSpan, "start" | "end">;

/** The style after an SGR sequence's parameters ("1;31"). */
function applySgr(style: Style, params: string): Style {
  const next: Style = { ...style };
  const list = params === "" ? ["0"] : params.split(";");
  for (let i = 0; i < list.length; i++) {
    const p = list[i]!;
    // 38:2::r:g:b and the like: one parameter, a color this doesn't keep.
    if (p.includes(":")) {
      if (p.startsWith("38")) delete next.color;
      continue;
    }
    const n = p === "" ? 0 : Number(p);
    if (n === 0) {
      delete next.color;
      delete next.bold;
      delete next.italic;
      delete next.underline;
    } else if (n === 1) next.bold = true;
    else if (n === 3) next.italic = true;
    else if (n === 4) next.underline = true;
    else if (n === 21 || n === 22) delete next.bold;
    else if (n === 23) delete next.italic;
    else if (n === 24) delete next.underline;
    else if (n >= 30 && n <= 37) next.color = COLORS[n - 30];
    else if (n >= 90 && n <= 97) next.color = COLORS[n - 90];
    else if (n === 39) delete next.color;
    else if (n === 38 || n === 48) {
      // 38;5;n (256 colors, the first 16 the usual ones) or 38;2;r;g;b.
      const mode = list[i + 1];
      if (mode === "5") {
        const c = Number(list[i + 2]);
        if (n === 38) {
          if (c >= 0 && c < 16) next.color = COLORS[c % 8];
          else delete next.color;
        }
        i += 2;
      } else if (mode === "2") {
        if (n === 38) delete next.color;
        i += 4;
      }
    }
  }
  return next;
}

const same = (a: Style, b: Style) => a.color === b.color && a.bold === b.bold && a.italic === b.italic && a.underline === b.underline;
const plain = (s: Style) => !s.color && !s.bold && !s.italic && !s.underline;

/** The index just past the string terminator (BEL or ESC \) from i on, or the end. */
function afterTerminator(raw: string, i: number): number {
  for (let j = i; j < raw.length; j++) {
    if (raw[j] === "\x07") return j + 1;
    if (raw[j] === "\x1b" && raw[j + 1] === "\\") return j + 2;
  }
  return raw.length;
}

/** raw without its escape sequences, and the styled runs of what is left; no spans when nothing is styled. */
export function splitAnsi(raw: string): { text: string; spans?: AnsiSpan[] } {
  if (!raw.includes("\x1b")) return { text: raw };
  let text = "";
  const spans: AnsiSpan[] = [];
  let style: Style = {};
  let runStart = 0;
  const close = () => {
    if (text.length > runStart && !plain(style)) {
      const last = spans[spans.length - 1];
      if (last && last.end === runStart && same(last, style)) last.end = text.length;
      else spans.push({ start: runStart, end: text.length, ...style });
    }
    runStart = text.length;
  };
  let i = 0;
  while (i < raw.length) {
    const esc = raw.indexOf("\x1b", i);
    if (esc < 0) {
      text += raw.slice(i);
      break;
    }
    text += raw.slice(i, esc);
    const kind = raw[esc + 1];
    if (kind === "[") {
      // CSI: parameter bytes, intermediate bytes, then a final byte from @ to ~.
      let j = esc + 2;
      while (j < raw.length) {
        const c = raw.charCodeAt(j);
        if (c >= 0x40 && c <= 0x7e) break;
        j++;
      }
      if (j >= raw.length) break; // cut off: what is left isn't text
      const params = raw.slice(esc + 2, j);
      if (raw[j] === "m" && !/^[<=>?]/.test(params)) {
        const next = applySgr(style, params);
        if (!same(next, style)) {
          close();
          style = next;
        }
      }
      i = j + 1;
    } else if (kind === "]" || kind === "P" || kind === "X" || kind === "^" || kind === "_") {
      // OSC (titles, links), DCS and the like run to their terminator.
      i = afterTerminator(raw, esc + 2);
    } else {
      // ESC, its intermediate bytes (the ( of a character set), then one final byte; or an ESC at the end.
      let j = esc + 1;
      while (j < raw.length && raw.charCodeAt(j) >= 0x20 && raw.charCodeAt(j) <= 0x2f) j++;
      i = Math.min(raw.length, j + 1);
    }
  }
  close();
  return spans.length > 0 ? { text, spans } : { text };
}
