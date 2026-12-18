// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Commands of the extensions file run in a new local shell tab: the tab
 * takes its command here when its shell connects, and types it once the
 * shell has stopped printing its start-up text.
 */
import { create } from "zustand";

import type { ActionObject, ExtensionAction } from "@/lib/extensions";
import { newTerminalSessionId, useTerminalStore } from "@/stores/terminalStore";

/** Commands waiting for their tab's shell, by session. Not kept across reloads, so nothing runs twice. */
const waiting = new Map<string, string>();

/** The command a new tab runs, once; undefined after the first call. */
export function takeCommandToRun(sessionId: string): string | undefined {
  const command = waiting.get(sessionId);
  waiting.delete(sessionId);
  return command;
}

/** Opens a local shell tab named label that runs command. */
export function runInLocalShell(command: string, label: string): string {
  const id = newTerminalSessionId();
  waiting.set(id, command);
  useTerminalStore.getState().addSession({ id, label, type: "local-shell" });
  return id;
}

/**
 * Calls run once output has been quiet for quietMs, or after maxMs at the
 * latest: a shell reads typed text best once its prompt is up.
 */
export function whenQuiet(run: () => void, quietMs = 300, maxMs = 3000): { output: () => void; cancel: () => void } {
  let done = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const fire = () => {
    if (done) return;
    done = true;
    clearTimeout(quiet);
    clearTimeout(latest);
    run();
  };
  const latest = setTimeout(fire, maxMs);
  return {
    output: () => {
      if (done) return;
      clearTimeout(quiet);
      quiet = setTimeout(fire, quietMs);
    },
    cancel: () => {
      done = true;
      clearTimeout(quiet);
      clearTimeout(latest);
    },
  };
}

/** A command action waiting for the dialog that shows it: run in a tab, or copy. */
export interface CommandRequest {
  action: ExtensionAction;
  obj: ActionObject;
  context: string;
  mode: "run" | "copy";
}

interface CommandDialogState {
  request: CommandRequest | null;
  open: (r: CommandRequest) => void;
  close: () => void;
}

/** The one command dialog (ExtensionCommandDialog), opened by runExtensionAction. */
export const useCommandDialog = create<CommandDialogState>()((set) => ({
  request: null,
  open: (request) => set({ request }),
  close: () => set({ request: null }),
}));
