// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A terminal screen for tests, with what the command capture reads of an
 * xterm Terminal: printable text that wraps at `cols`, CR, LF, backspace,
 * erase to the end of the line, cursor moves on a row (CSI C, D and G), the
 * alternate screen (CSI ?1049 h and l),
 * OSC handlers called where the parser meets them (as xterm calls them: the
 * last registered first, until one returns true), and markers. Its
 * scrollback never drops lines unless `dropTop` says so.
 */
interface Row {
  cells: string[];
  isWrapped: boolean;
}

interface Marker {
  id: number;
  line: number;
  isDisposed: boolean;
  dispose(): void;
  onDispose(): { dispose(): void };
}

export class FakeScreen {
  cols: number;
  rows = 24;
  private rowsOf: Row[] = [{ cells: [], isWrapped: false }];
  private x = 0;
  private y = 0;
  private alternate = false;
  private markers = new Set<Marker>();
  private osc = new Map<number, Array<(data: string) => boolean | Promise<boolean>>>();
  private parsedListeners = new Set<() => void>();

  constructor(cols = 40) {
    this.cols = cols;
  }

  /** The buffers as they are now; read it again after a write. */
  get buffer() {
    const getLine = (y: number) => {
      const row = this.rowsOf[y];
      if (!row) return undefined;
      const cols = this.cols;
      return {
        isWrapped: row.isWrapped,
        length: cols,
        translateToString(trimRight = false, start = 0, end = cols) {
          let s = "";
          for (let i = start; i < end; i++) s += row.cells[i] ?? " ";
          return trimRight ? s.replace(/\s+$/, "") : s;
        },
        getCell(x: number) {
          const ch = row.cells[x] ?? "";
          return { getChars: () => ch, getWidth: () => 1 };
        },
      };
    };
    const normal = { type: "normal" as const, cursorX: this.x, cursorY: this.y, baseY: 0, viewportY: 0, length: this.rowsOf.length, getLine };
    const alternate = { type: "alternate" as const, cursorX: 0, cursorY: 0, baseY: 0, viewportY: 0, length: 0, getLine: () => undefined };
    return { normal, alternate, active: this.alternate ? alternate : normal };
  }

  parser = {
    registerOscHandler: (ident: number, cb: (data: string) => boolean | Promise<boolean>) => {
      const handlers = this.osc.get(ident) ?? [];
      handlers.push(cb);
      this.osc.set(ident, handlers);
      return { dispose: () => { const i = handlers.indexOf(cb); if (i >= 0) handlers.splice(i, 1); } };
    },
  };

  registerMarker(offset = 0): Marker {
    const markers = this.markers;
    const m: Marker = {
      id: markers.size,
      line: this.y + offset,
      isDisposed: false,
      dispose() {
        if (m.isDisposed) return;
        m.isDisposed = true;
        m.line = -1;
        markers.delete(m);
      },
      onDispose: () => ({ dispose() {} }),
    };
    markers.add(m);
    return m;
  }

  onWriteParsed(cb: () => void) {
    this.parsedListeners.add(cb);
    return { dispose: () => this.parsedListeners.delete(cb) };
  }

  /** The scrollback drops its top `n` rows, as xterm's does when it is full. */
  dropTop(n: number) {
    this.rowsOf.splice(0, n);
    this.y = Math.max(0, this.y - n);
    for (const m of [...this.markers]) {
      m.line -= n;
      if (m.line < 0) m.dispose();
    }
  }

  write(data: string | Uint8Array, callback?: () => void) {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === "\x1b") {
        i = this.escape(text, i);
      } else if (ch === "\r") {
        if (!this.alternate) this.x = 0;
      } else if (ch === "\n") {
        if (!this.alternate) this.lineFeed(false);
      } else if (ch === "\b") {
        if (!this.alternate) this.x = Math.max(0, this.x - 1);
      } else if (ch >= " " && !this.alternate) {
        if (this.x >= this.cols) {
          this.lineFeed(true);
          this.x = 0;
        }
        this.rowsOf[this.y]!.cells[this.x++] = ch;
      }
    }
    for (const cb of this.parsedListeners) cb();
    callback?.();
  }

  writeln(line: string) {
    this.write(`${line}\r\n`);
  }

  /** The normal screen's rows as text. */
  text(): string {
    return this.rowsOf.map((r) => r.cells.join("").replace(/\s+$/, "")).join("\n");
  }

  private lineFeed(wrapped: boolean) {
    this.y++;
    if (!this.rowsOf[this.y]) this.rowsOf[this.y] = { cells: [], isWrapped: wrapped };
  }

  private escape(text: string, i: number): number {
    if (text[i + 1] === "]") {
      const end = text.indexOf("\x07", i);
      if (end < 0) return text.length - 1;
      const body = text.slice(i + 2, end);
      const semi = body.indexOf(";");
      const handlers = this.osc.get(Number(semi < 0 ? body : body.slice(0, semi))) ?? [];
      for (const handler of [...handlers].reverse()) {
        if (handler(semi < 0 ? "" : body.slice(semi + 1)) === true) break;
      }
      return end;
    }
    if (text[i + 1] === "[") {
      let j = i + 2;
      while (j < text.length && !/[@-~]/.test(text[j]!)) j++;
      const seq = text.slice(i + 2, j + 1);
      const n = Math.max(1, Number(seq.slice(0, -1)) || 1);
      if (seq === "?1049h") this.alternate = true;
      else if (seq === "?1049l") this.alternate = false;
      else if (this.alternate) return j;
      else if (seq === "K") this.rowsOf[this.y]!.cells.length = this.x;
      // Cursor moves on the row, as zsh draws its right prompt with them.
      else if (seq.endsWith("C")) this.x = Math.min(this.cols - 1, this.x + n);
      else if (seq.endsWith("D")) this.x = Math.max(0, this.x - n);
      else if (seq.endsWith("G")) this.x = Math.min(this.cols - 1, n - 1);
      return j;
    }
    return i + 1;
  }
}
