// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { exactLogTime, formatLogTime, splitLogTime } from "../log-time";

describe("formatLogTime", () => {
  const at = new Date(2026, 9, 5, 22, 11, 50, 214);
  const sameDay = at.getTime() + 60_000;

  it("shows the time of day with milliseconds on the user's clock", () => {
    expect(formatLogTime(at, { hour12: false, now: sameDay })).toBe("22:11:50.214");
    expect(formatLogTime(at, { hour12: true, now: sameDay })).toBe("10:11:50.214 PM");
    expect(formatLogTime(new Date(2026, 9, 5, 0, 5, 1, 7), { hour12: true, now: sameDay })).toBe("12:05:01.007 AM");
  });

  it("puts the date in front for another day", () => {
    const text = formatLogTime(at, { hour12: false, now: at.getTime() + 2 * 86_400_000 });
    expect(text.endsWith(" 22:11:50.214")).toBe(true);
    expect(text).toMatch(/5/);
  });

  it("is empty for no time", () => {
    expect(formatLogTime("not a time")).toBe("");
  });
});

describe("exactLogTime and splitLogTime", () => {
  it("gives RFC 3339 in UTC, and splits a line's own leading time off", () => {
    expect(exactLogTime(Date.parse("2026-10-05T22:11:50.214Z"))).toBe("2026-10-05T22:11:50.214Z");
    const { at, text } = splitLogTime("2026-10-05T22:11:50Z ERROR boom");
    expect(at?.toISOString()).toBe("2026-10-05T22:11:50.000Z");
    expect(text).toBe("ERROR boom");
    expect(splitLogTime("no time here")).toEqual({ text: "no time here" });
  });
});
