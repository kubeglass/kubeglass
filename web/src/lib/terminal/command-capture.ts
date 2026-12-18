// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Picks the commands for a shell tab's command history out of what the user
 * typed. An entry is only ever what the user's keys and pastes made: the
 * screen is a check, never where the text comes from, so nothing a program
 * prints (concealed text, a forged prompt, a cursor-position request) can
 * put a command into the history.
 *
 * A line is recorded when all of these hold:
 * - It was typed with printable keys and pastes, Backspace aside. A line an
 *   editing or recall key touched (an arrow, Tab, Home, End, Ctrl+R, Ctrl+A,
 *   Ctrl+W, Ctrl+U and the other control keys) isn't recorded; Ctrl+L,
 *   which only redraws the screen, keeps the line.
 * - The shell echoed it: at Enter, or once the echo has caught up, the
 *   screen shows the typed text where the cursor is.
 * - The text before it on the screen ends like a shell's prompt: $, #, %,
 *   >, ❯, ➜ or λ and a space, or OSC 133's B marks where the typing began.
 *   A prompt that names a password, passphrase, PIN, token, secret, key,
 *   MFA or one-time code doesn't count, nor does a bare "❯ " under a row
 *   that names one, nor a continuation prompt (bash's "> ", zsh's "for> ").
 * - The shell went on and ran it, rather than asking for another line: its
 *   output or next prompt appeared, OSC 133's C came, or the screen was
 *   cleared. A command over continuation lines, and a paste of more than
 *   one line, are left out whole.
 *
 * Left out besides: a line typed with a space first, which bash
 * (ignorespace, ignoreboth) and zsh (HIST_IGNORE_SPACE) keep out of their
 * own history; what is typed in a program that takes the screen (vim,
 * less, top), and lines at a prompt that ends in none of those marks. A
 * program's own prompt that ends in one of them, such as python's ">>> ",
 * counts as a shell's, so a secret a program asks for at a prompt that
 * names none of the words, and echoes, can be recorded: it is on the
 * screen already.
 */
import type { IBufferCell, IBufferLine, IDisposable, IMarker, Terminal } from "@xterm/xterm";

/** The parts of an xterm Terminal the capture reads. */
export type CaptureTerminal = Pick<Terminal, "registerMarker" | "onWriteParsed" | "cols"> & {
  readonly buffer: {
    readonly active: { readonly type: "normal" | "alternate" };
    readonly normal: {
      readonly cursorX: number;
      readonly cursorY: number;
      readonly baseY: number;
      getLine(y: number): (Pick<IBufferLine, "isWrapped" | "translateToString"> & { getCell(x: number): Pick<IBufferCell, "getChars" | "getWidth"> | undefined }) | undefined;
    };
  };
  readonly parser: Pick<Terminal["parser"], "registerOscHandler">;
};

export interface CommandCapture extends IDisposable {
  /** A key the user pressed (xterm's onKey), as the data it sends to the shell. */
  key(data: string): void;
  /** Text the user pasted, or typed without a key event (an input method, a phone's keyboard). */
  text(data: string): void;
  /** A new shell on the same terminal: forget the line in progress and the command waiting to run. */
  reset(): void;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/**
 * Where a piece of xterm's onData came from: the key xterm's onKey just
 * gave, text the user pasted or put in some other way, or one of xterm's own
 * replies (cursor position, focus, mouse and device reports), which begin
 * with ESC. A bracketed paste begins with ESC [200~ and is the user's.
 */
export function inputSource(lastKey: string | null, data: string): "key" | "text" | "reply" {
  if (lastKey !== null && data === lastKey) return "key";
  if (data.startsWith("\x1b") && !data.startsWith(PASTE_START)) return "reply";
  return "text";
}

/** A shell's prompt ends in one of these and a space. */
const SHELL_PROMPT = /[$#%>❯➜λ] $/u;

/** The words of zsh's continuation prompt (PS2 "%_> "); bash's is a bare "> ". */
const PS2_WORD = "(?:for|while|until|foreach|repeat|select|if|then|else|elif|case|function|always|quote|dquote|bquote|cmdand|cmdor|pipe|cmdsubst|mathsubst|subsh|cursh|brace|heredoc|heredocd|array|errpipe)";
const PS2 = new RegExp(`^(?:${PS2_WORD} )*${PS2_WORD}?>\\s?$`);

/**
 * A prompt that asks for a secret: one of these words standing on its own
 * (not part of a path, a host name or another word, as in "~/tokens" or
 * "token-host"), then up to 80 more characters to the end, whatever mark
 * ends them ("Password: ", "Token for https://vault.example: ",
 * "Password $ ", "Enter PIN # "). A shell prompt that shows only a
 * directory's name, when the name is one of these words, is taken for one
 * too and records nothing.
 */
const SECRET_WORDS = [
  "password", "passwd", "passphrase", "passcode", "pin", "token", "secret", "credential", "api[ _-]?key", "access[ _-]?key",
  "private key", "licen[cs]e[ _-]?key", "encryption key", "recovery (?:code|key)", "seed phrase", "otp", "mfa", "2fa",
  "one-time", "verification code", "auth(?:entication)? code", "passwort", "kennwort", "wachtwoord", "mot de passe",
  "contraseña", "clave", "senha", "hasło", "lösenord", "passord", "parola", "пароль", "mật khẩu", "パスワード", "暗証番号",
  "密码", "密碼", "비밀번호",
].join("|");
const SECRET_PROMPT = new RegExp(`(?<![\\w./~@-])(?:${SECRET_WORDS})s?(?![\\w-])[^\\n]{0,80}$`, "iu");
/**
 * A two-line prompt's bare mark ("Paste your token" on the row above,
 * then "❯ "), whose row above says what is asked. A bare $, # or % follows
 * a command's output too often for the row above it to count.
 */
const BARE_MARK = /^[❯➜λ] ?$/u;

/** A line being typed. */
interface Line {
  typed: string;
  /** Only printable keys, pastes of one line and Backspace made it. */
  clean: boolean;
}

/** A line sent with Enter, whose echo the screen doesn't show yet. */
interface Entered {
  typed: string;
  /** The cursor's row at Enter. */
  row: IMarker;
  /** OSC 133 C came: the shell runs it. */
  ran: boolean;
}

/** A command the user entered, waiting for the shell to go on and run it. */
interface Held {
  command: string;
  /** The row its typing ended on. */
  row: IMarker;
}

/** Follows the user's typing and the terminal's output, and calls `record` with each command the shell ran. */
export function attachCommandCapture(term: CaptureTerminal, record: (command: string) => void): CommandCapture {
  const buf = () => term.buffer.normal;
  const cursorRow = () => buf().baseY + buf().cursorY;

  /** Row y's text from column from to column to; a full row that wraps loses the empty cell a wide character left at its end. */
  const rowText = (y: number, from = 0, to?: number) => {
    const line = buf().getLine(y);
    if (!line) return "";
    const s = line.translateToString(false, from, to);
    const next = buf().getLine(y + 1);
    if (to === undefined && next?.isWrapped && line.getCell(term.cols - 1)?.getChars() === "" && next.getCell(0)?.getWidth() === 2) return s.slice(0, -1);
    return s;
  };
  /** The first row of the logical line row y is on (the rows a long line wraps onto). */
  const topOf = (y: number) => {
    let top = y;
    while (top > 0 && buf().getLine(top)?.isWrapped) top--;
    return top;
  };
  /** The logical line's text from its start up to column col of row y. */
  const textBefore = (y: number, col: number) => {
    let s = "";
    for (let r = topOf(y); r < y; r++) s += rowText(r);
    return s + rowText(y, 0, col);
  };
  /** The whole logical line row y is on, without the spaces at its end. */
  const lineText = (y: number) => {
    let s = "";
    let r = topOf(y);
    do s += rowText(r++);
    while (buf().getLine(r)?.isWrapped);
    return s.trimEnd();
  };

  let line: Line = { typed: "", clean: true };
  let entered: Entered | null = null;
  let held: Held | null = null;
  // Where OSC 133's B (the prompt ends, typing begins) was last met.
  let promptEnd: { row: IMarker; col: number } | null = null;
  let screen = term.buffer.active.type;

  const freshLine = () => {
    line = { typed: "", clean: true };
  };
  const dropEntered = () => {
    entered?.row.dispose();
    entered = null;
  };
  const dropHeld = () => {
    held?.row.dispose();
    held = null;
  };
  const flush = () => {
    const h = held;
    if (!h) return;
    dropHeld();
    record(h.command);
  };

  /** Whether OSC 133's B was met where prompt, the text before the typing on row y's logical line, ends. */
  const markedPrompt = (y: number, prompt: string) => {
    const b = promptEnd;
    if (!b || b.row.line < 0 || topOf(b.row.line) !== topOf(y)) return false;
    return textBefore(b.row.line, b.col).length === prompt.length;
  };

  /** Whether prompt, the text before the typing on row y's logical line, asks for a secret. */
  const asksSecret = (y: number, prompt: string) => {
    if (SECRET_PROMPT.test(prompt)) return true;
    const top = topOf(y);
    return BARE_MARK.test(prompt) && top > 0 && SECRET_PROMPT.test(lineText(top - 1));
  };

  /**
   * The line e against shown, the text before the cursor (or the whole line,
   * whole, once the shell answered the Enter): false while it doesn't show the
   * typed text yet. Once it does, the line waits to be recorded, or goes.
   */
  const check = (e: Entered, shown: string, y: number, whole: boolean): boolean => {
    const typed = whole ? e.typed.trimEnd() : e.typed;
    if (!shown.endsWith(typed)) return false;
    const prompt = shown.slice(0, shown.length - typed.length);
    const atPrompt = !PS2.test(prompt) && (SHELL_PROMPT.test(prompt) || markedPrompt(y, prompt)) && !asksSecret(y, prompt);
    if (!atPrompt) {
      e.row.dispose();
      return true;
    }
    // A new command at the shell's prompt: the one before has run.
    flush();
    held = { command: e.typed.trim(), row: e.row };
    if (e.ran) flush();
    return true;
  };

  const enter = () => {
    const l = line;
    freshLine();
    dropEntered();
    if (!l.clean || !l.typed.trim() || term.buffer.active.type !== "normal") return;
    // A space first keeps a line out of the shell's own history (bash's ignorespace, zsh's HIST_IGNORE_SPACE): out of this one too.
    if (/^\s/.test(l.typed)) return;
    const y = cursorRow();
    const e: Entered = { typed: l.typed, row: term.registerMarker(0), ran: false };
    if (!check(e, textBefore(y, buf().cursorX), y, false)) entered = e;
  };

  /** One character the user typed or pasted; pasted, a new line leaves the line out. */
  const char = (ch: string, pasted: boolean) => {
    if (term.buffer.active.type !== "normal") line.clean = false;
    if (ch === "\r" || ch === "\n") {
      if (pasted) line.clean = false;
      else enter();
    } else if (ch === "\x7f" || ch === "\b") {
      line.typed = [...line.typed].slice(0, -1).join("");
    } else if (ch === "\x03") {
      // Ctrl+C: the line goes.
      freshLine();
    } else if (ch === "\x0c") {
      // Ctrl+L redraws the screen and keeps the line.
    } else if (ch === "\x04" && line.typed === "") {
      // Ctrl+D on an empty line ends the program.
    } else if (ch < " ") {
      line.clean = false;
    } else {
      line.typed += ch;
    }
  };

  /** After each write: the buffer, the line whose echo was awaited, the command waiting. */
  const parsed = term.onWriteParsed(() => {
    const type = term.buffer.active.type;
    if (type !== screen) {
      // Into or out of a program that takes the screen: what was typed there is no command.
      screen = type;
      freshLine();
    }
    const cursor = cursorRow();
    const e = entered;
    if (e) {
      if (e.row.line < 0) {
        dropEntered();
      } else if (cursor === e.row.line) {
        if (check(e, textBefore(cursor, buf().cursorX), cursor, false)) entered = null;
      } else {
        // The shell answered the Enter: its echo ends the line.
        entered = null;
        if (!check(e, lineText(e.row.line), e.row.line, true)) e.row.dispose();
      }
    }
    if (held && !entered) {
      const last = held.row.line;
      if (last < 0) {
        // Cleared with the screen, as clear does: the shell went on.
        flush();
      } else if (cursor > last) {
        const before = rowText(cursor, 0, buf().cursorX);
        // A continuation prompt right under it: the command goes on, and is left out whole.
        if (cursor === last + 1 && PS2.test(before) && before.trim() !== "") dropHeld();
        else if (cursor > last + 1 || buf().cursorX > 0) flush();
      }
    }
  });

  // OSC 133 as the parser meets it: B says where a prompt ends, C that the
  // command the user entered runs. Neither gives any text.
  const osc = term.parser.registerOscHandler(133, (data) => {
    const mark = data.charAt(0);
    if (mark === "B") {
      promptEnd?.row.dispose();
      promptEnd = { row: term.registerMarker(0), col: buf().cursorX };
    } else if (mark === "C") {
      if (entered) entered.ran = true;
      else flush();
    }
    return true;
  });

  return {
    key(data) {
      // An escape sequence (an arrow, Home, Delete, Alt and a key): the shell decides what the line is.
      if (data.includes("\x1b")) {
        line.clean = false;
        return;
      }
      for (const ch of data) char(ch, false);
    },
    text(data) {
      const body = data.startsWith(PASTE_START) ? data.slice(PASTE_START.length).replace(PASTE_END, "") : data;
      if (body.includes("\x1b")) {
        line.clean = false;
        return;
      }
      for (const ch of body) char(ch, true);
    },
    reset() {
      freshLine();
      dropEntered();
      dropHeld();
      promptEnd?.row.dispose();
      promptEnd = null;
    },
    dispose() {
      this.reset();
      osc.dispose();
      parsed.dispose();
    },
  };
}
