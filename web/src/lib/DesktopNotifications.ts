// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Browser notifications for long terminal commands that finish while the
 * tab is in the background.
 */
import { t } from "@/i18n";
import { formatDuration } from "@/lib/utils";

/**
 * Check whether notification permission is currently granted.
 */
export function hasNotificationPermission(): boolean {
  if (typeof Notification === "undefined") return false;
  return Notification.permission === "granted";
}

/**
 * Determine whether a desktop notification should be shown.
 *
 * Notifications are only useful when the user isn't looking at the
 * terminal tab and the command ran long enough to warrant an alert.
 *
 * @param isFocused  Whether the browser tab/window is currently focused.
 * @param duration   How long the command ran, in seconds.
 * @param threshold  Minimum duration (seconds) before notifying.
 * @returns `true` if the tab is not focused AND duration exceeds threshold.
 */
export function shouldNotify(
  isFocused: boolean,
  duration: number,
  threshold: number
): boolean {
  return !isFocused && duration > threshold;
}

/**
 * Show a desktop notification for a completed command.
 *
 * Falls back silently if notifications are not permitted or the API
 * is unavailable.
 *
 * @param command   The command string that was executed (truncated for display), when known.
 * @param exitCode  The exit code of the finished command.
 * @param duration  How long the command ran, in seconds.
 */
export function notifyCommandComplete(
  command: string | undefined,
  exitCode: number,
  duration: number
): void {
  if (!hasNotificationPermission()) return;

  const title = exitCode === 0 ? t("terminal.notify.succeeded") : t("terminal.notify.failed");

  // Truncate long commands for the notification body.
  const displayCmd =
    command && command.length > 80 ? `${command.slice(0, 77)}…` : command;

  const finished = t("terminal.notify.finishedAfter", { exitCode: String(exitCode), duration: formatDuration(Math.round(duration)) });
  const body = displayCmd ? `${displayCmd}\n${finished}` : finished;

  try {
    const notification = new Notification(title, {
      body,
      tag: `kubeglass-cmd-${Date.now()}`,
      silent: exitCode === 0,
    });

    // Auto-close after 8 seconds.
    setTimeout(() => notification.close(), 8_000);

    // Focus the window when the user clicks the notification.
    notification.addEventListener("click", () => {
      window.focus();
      notification.close();
    });
  } catch {
    // Notification constructor can throw in some environments (e.g. SSR).
  }
}
