// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The ways KubeGlass tells you something started: a chime, and a desktop notification. */

/** Whether now falls in the quiet hours, which may run past midnight (22:00 to 08:00). */
export function inQuietHours(enabled: boolean, start: string, end: string, now = new Date()): boolean {
  if (!enabled) return false;
  const minutes = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };
  const at = now.getHours() * 60 + now.getMinutes();
  const from = minutes(start);
  const to = minutes(end);
  return from > to ? at >= from || at < to : at >= from && at < to;
}

let audio: AudioContext | undefined;

/**
 * Two short notes. Browsers allow sound only after the page was clicked,
 * so the Settings toggle plays it once to unlock it.
 */
export function playChime(): void {
  try {
    audio ??= new AudioContext();
    const ctx = audio;
    if (ctx.state === "suspended") void ctx.resume();
    const now = ctx.currentTime;
    const tone = (freq: number, start: number, dur: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.04, start);
      gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + dur);
    };
    tone(523.25, now, 0.12);
    tone(659.25, now + 0.08, 0.14);
  } catch {
    // No audio here.
  }
}

/** A desktop notification, when the browser allows them; a click brings KubeGlass forward. */
export function desktopNotify(title: string, body: string, tag: string, onClick?: () => void): void {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    const n = new Notification(title, { body, tag });
    n.addEventListener("click", () => {
      window.focus();
      onClick?.();
      n.close();
    });
  } catch {
    // Some browsers allow notifications only from a service worker.
  }
}
