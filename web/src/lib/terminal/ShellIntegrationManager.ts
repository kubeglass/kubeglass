// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Parses OSC 133 shell-integration sequences to identify command blocks in terminal output. */
import type { IDisposable, Terminal } from "@xterm/xterm";

import type { CommandBlock } from "@/types/terminal";

/** Events emitted by {@link ShellIntegrationManager}. */
interface ShellIntegrationEvents {
  "prompt-start": CommandBlock;
  "command-start": CommandBlock;
  "output-start": CommandBlock;
  "command-end": CommandBlock;
}

type EventName = keyof ShellIntegrationEvents;
type EventHandler<T extends EventName> = (data: ShellIntegrationEvents[T]) => void;

/**
 * Matches all four OSC 133 sequences.
 *
 * Groups:
 *   1 -> marker letter (A | B | C | D)
 *   2 -> optional exit-code digits after `D;`
 *
 * Both `\x07` (BEL) and `\x1b\\` (ST) are accepted as terminators.
 */
// eslint-disable-next-line no-control-regex
const OSC_133_RE = /\x1b\]133;([ABCD])(?:;(\d+))?(?:\x07|\x1b\\)/g;

let nextBlockId = 0;
function generateBlockId(): string {
  return `blk-${Date.now()}-${nextBlockId++}`;
}

export class ShellIntegrationManager {
  /** Completed and in-progress command blocks ordered by appearance. */
  private blocks: CommandBlock[] = [];

  /** The block currently being constructed (between prompt-start and command-end). */
  private pendingBlock: CommandBlock | null = null;

  /** Event listener map. */
  private listeners: { [K in EventName]?: Set<EventHandler<K>> } = {};

  /** Register an event handler. */
  on<T extends EventName>(event: T, handler: EventHandler<T>): void {
    if (!this.listeners[event]) {
      (this.listeners as Record<string, Set<unknown>>)[event] = new Set();
    }
    (this.listeners[event] as Set<EventHandler<T>>).add(handler);
  }

  /** Remove a previously registered handler. */
  off<T extends EventName>(event: T, handler: EventHandler<T>): void {
    this.listeners[event]?.delete(handler);
  }

  /** Emit an event to all registered handlers. */
  private emit<T extends EventName>(event: T, data: ShellIntegrationEvents[T]): void {
    const set = this.listeners[event];
    if (!set) return;
    for (const handler of set) {
      try {
        handler(data);
      } catch (err) {
        if (import.meta.env.DEV) console.error(`[ShellIntegrationManager] Handler error on "${event}":`, err);
      }
    }
  }

  /**
   * One OSC 133 mark, as the terminal's parser meets it (attachShellIntegration):
   * data is what follows "133;" ("A", "D;1"), row the cursor's line in the
   * whole buffer at that point, which the gutter and Export read.
   */
  mark(data: string, row: number): void {
    switch (data.charAt(0)) {
      case "A":
        this.handlePromptStart(row);
        break;
      case "B":
        this.handleCommandStart(row);
        break;
      case "C":
        this.handleOutputStart(row);
        break;
      case "D": {
        const code = /^D;(\d+)/.exec(data);
        this.handleCommandEnd(row, code ? parseInt(code[1]!, 10) : 0);
        break;
      }
    }
  }

  /** data without its OSC 133 marks, as a recording keeps the output. */
  static strip(data: string): string {
    return data.replace(OSC_133_RE, "");
  }

  private handlePromptStart(cursorRow: number): void {
    // If there's already a pending block without a command-end, finalize it.
    if (this.pendingBlock && this.pendingBlock.commandEnd == null) {
      this.pendingBlock = {
        ...this.pendingBlock,
        commandEnd: cursorRow,
        endTime: Date.now(),
      };
      this.blocks[this.blocks.length - 1] = this.pendingBlock;
    }

    const block: CommandBlock = {
      id: generateBlockId(),
      promptStart: cursorRow,
      commandStart: cursorRow,
      outputStart: cursorRow,
      startTime: Date.now(),
    };

    this.pendingBlock = block;
    this.blocks.push(block);
    this.emit("prompt-start", block);
  }

  private handleCommandStart(cursorRow: number): void {
    if (!this.pendingBlock) return;
    this.pendingBlock = { ...this.pendingBlock, commandStart: cursorRow };
    this.blocks[this.blocks.length - 1] = this.pendingBlock;
    this.emit("command-start", this.pendingBlock);
  }

  private handleOutputStart(cursorRow: number): void {
    if (!this.pendingBlock) return;
    this.pendingBlock = { ...this.pendingBlock, outputStart: cursorRow };
    this.blocks[this.blocks.length - 1] = this.pendingBlock;
    this.emit("output-start", this.pendingBlock);
  }

  private handleCommandEnd(cursorRow: number, exitCode: number): void {
    if (!this.pendingBlock) return;
    this.pendingBlock = {
      ...this.pendingBlock,
      commandEnd: cursorRow,
      exitCode,
      endTime: Date.now(),
    };
    this.blocks[this.blocks.length - 1] = this.pendingBlock;
    this.emit("command-end", this.pendingBlock);
    this.pendingBlock = null;
  }

  /** Return a shallow copy of all command blocks. */
  getBlocks(): CommandBlock[] {
    return [...this.blocks];
  }

  /**
   * Find the command block that contains the given buffer line.
   *
   * A line is "in" a block if it falls between `promptStart` and
   * `commandEnd` (or the block is still in progress).
   */
  getBlockAtLine(line: number): CommandBlock | undefined {
    // Search from most recent to oldest for better average-case perf.
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const b = this.blocks[i];
      if (!b) continue;
      const end = b.commandEnd ?? Infinity;
      if (line >= b.promptStart && line <= end) {
        return b;
      }
    }
    return undefined;
  }

  /**
   * Navigate to the previous or next command block relative to the
   * current cursor line.
   *
   * @param direction   `'prev'` or `'next'`.
   * @param currentLine The current cursor line in the buffer.
   * @returns The target block, or `undefined` if navigation is not possible.
   */
  navigateToBlock(
    direction: "prev" | "next",
    currentLine: number,
  ): CommandBlock | undefined {
    if (this.blocks.length === 0) return undefined;

    // Find the index of the block containing (or nearest to) currentLine.
    let currentIdx = -1;
    for (let i = 0; i < this.blocks.length; i++) {
      const b = this.blocks[i];
      if (!b) continue;
      const end = b.commandEnd ?? Infinity;
      if (currentLine >= b.promptStart && currentLine <= end) {
        currentIdx = i;
        break;
      }
      if (b.promptStart > currentLine) {
        // We've passed the current line - previous block is the nearest.
        currentIdx = i;
        break;
      }
    }

    if (currentIdx === -1) {
      // currentLine is past all blocks - treat last block as current.
      currentIdx = this.blocks.length - 1;
    }

    const targetIdx = direction === "prev" ? currentIdx - 1 : currentIdx + 1;

    if (targetIdx < 0 || targetIdx >= this.blocks.length) return undefined;
    return this.blocks[targetIdx];
  }

  /**
   * Return a shell RC snippet that emits OSC 133 sequences.
   *
   * Inject this into the shell's startup to enable shell integration.
   * The returned string should be `eval`'d or appended to the shell's
   * rc file before the session starts.
   *
   * @param shell The target shell type.
   */
  static getInitScript(shell: "bash" | "zsh" | "sh"): string {
    switch (shell) {
      case "zsh":
        return [
          "# KubeGlass shell integration (zsh)",
          '__kubeglass_prompt_start() { printf "\\e]133;A\\a"; }',
          '__kubeglass_command_start() { printf "\\e]133;B\\a"; }',
          '__kubeglass_output_start() { printf "\\e]133;C\\a"; }',
          '__kubeglass_command_end() { printf "\\e]133;D;%s\\a" "$?"; }',
          "autoload -Uz add-zsh-hook",
          "add-zsh-hook precmd __kubeglass_prompt_start",
          "add-zsh-hook preexec __kubeglass_command_start",
          "# Output start is emitted by precmd after prompt rendering",
          '__kubeglass_precmd() { __kubeglass_command_end; __kubeglass_prompt_start; }',
          "# Wrap PROMPT to include output-start marker after displayed prompt",
           
          'PROMPT="%{$(printf \'\\e]133;B\\a\')%}${PROMPT}%{$(printf \'\\e]133;C\\a\')%}"',
        ].join("\n");

      case "bash":
        return [
          "# KubeGlass shell integration (bash)",
          '__kubeglass_prompt_start() { printf "\\e]133;A\\a"; }',
          '__kubeglass_command_start() { printf "\\e]133;B\\a"; }',
          '__kubeglass_output_start() { printf "\\e]133;C\\a"; }',
          '__kubeglass_command_end() { printf "\\e]133;D;%s\\a" "$?"; }',
          "",
          '__kubeglass_debug_trap() { __kubeglass_command_start; __kubeglass_output_start; }',
          'trap __kubeglass_debug_trap DEBUG',
          "",
           
          'PROMPT_COMMAND="__kubeglass_command_end;__kubeglass_prompt_start;${PROMPT_COMMAND}"',
        ].join("\n");

      case "sh":
        return [
          "# KubeGlass shell integration (sh / POSIX)",
          '# Minimal support - prompt start + command end only',
          '__kubeglass_ps1_prefix=\'\\033]133;A\\007\'',
          '__kubeglass_ps1_suffix=\'\\033]133;B\\007\'',
           
          'PS1="${__kubeglass_ps1_prefix}${PS1}${__kubeglass_ps1_suffix}"',
        ].join("\n");

      default:
        return "";
    }
  }

  /** Remove all blocks and listeners. */
  destroy(): void {
    this.blocks = [];
    this.pendingBlock = null;
    for (const key of Object.keys(this.listeners) as EventName[]) {
      delete this.listeners[key];
    }
  }
}

/**
 * Feeds term's OSC 133 marks to manager where xterm's parser meets them, so
 * a mark after output in the same chunk gets its own line, counted in the
 * whole buffer, not the window. Register it after the command capture's
 * handler: it lets the handlers registered before it see the mark too.
 */
export function attachShellIntegration(term: Pick<Terminal, "parser" | "buffer">, manager: ShellIntegrationManager): IDisposable {
  return term.parser.registerOscHandler(133, (data) => {
    const buf = term.buffer.active;
    manager.mark(data, buf.baseY + buf.cursorY);
    return false;
  });
}
