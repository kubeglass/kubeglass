// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Starts and stops a shell's recording (kept by the terminal store) and
 * exports it as asciicast v2, for asciinema, or as plain text.
 */
import { kubeToast } from "@/components/notifications/Toast";
import { t } from "@/i18n";
import { MAX_RECORDING_ENTRIES, terminalInstances, useTerminalStore } from "@/stores/terminalStore";
import type { TerminalRecording } from "@/types/terminal";

/** Export a recording as asciicast v2 format */
function exportAsAsciicast(recording: TerminalRecording): string {
  const header = {
    version: 2,
    width: recording.width,
    height: recording.height,
    timestamp: Math.floor(recording.startedAt / 1000),
    title: t("recorder.kubeglassTerminalRecording"),
    env: { SHELL: "/bin/bash", TERM: "xterm-256color" },
  };

  const lines = [JSON.stringify(header)];
  for (const entry of recording.entries) {
    lines.push(JSON.stringify([entry.time, entry.type, entry.data]));
  }
  return `${lines.join("\n")  }\n`;
}

/** Export a recording as plain text transcript */
function exportAsText(recording: TerminalRecording): string {
  return recording.entries
    .filter((e) => e.type === "o")
    .map((e) => e.data)
    .join("");
}

/** Download a recording file */
export function downloadRecording(recording: TerminalRecording, format: "cast" | "txt") {
  const content = format === "cast" ? exportAsAsciicast(recording) : exportAsText(recording);
  const mimeType = format === "cast" ? "application/x-asciicast" : "text/plain";
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `kubeglass-recording-${recording.id}.${format}`;
  a.click();
  URL.revokeObjectURL(url);
}

/** The shell's recording to save: the one running, else its last. */
export function recordingOf(recordings: readonly TerminalRecording[], sessionId: string): TerminalRecording | undefined {
  return recordings.find((r) => r.sessionId === sessionId && r.endedAt == null)
    ?? recordings.filter((r) => r.sessionId === sessionId).at(-1);
}

/** Says a recording ended, with a Download on the toast; full when it stopped at its limit by itself. */
export function sayRecordingEnded(recording: TerminalRecording, full = false): void {
  const message = full ? t("recorder.full", { count: MAX_RECORDING_ENTRIES }) : t("recorder.stopped");
  kubeToast.action(message, t("recorder.download"), () => downloadRecording(recording, "cast"));
}

/**
 * Starts recording a shell at its terminal's size, or stops the recording
 * running and offers it to download.
 */
export function toggleRecording(sessionId: string): void {
  const store = useTerminalStore.getState();
  const running = store.recordings.find((r) => r.sessionId === sessionId && r.endedAt == null);
  if (running) {
    store.stopRecording(running.id);
    const ended = useTerminalStore.getState().recordings.find((r) => r.id === running.id);
    if (ended) sayRecordingEnded(ended);
    return;
  }
  const term = terminalInstances[sessionId];
  store.startRecording(sessionId, term?.cols ?? 80, term?.rows ?? 24);
}
