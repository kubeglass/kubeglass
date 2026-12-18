// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { inQuietHours } from "@/lib/notify";

const at = (hh: number, mm = 0) => new Date(2026, 9, 5, hh, mm);

describe("inQuietHours", () => {
  it("is never quiet when off", () => {
    expect(inQuietHours(false, "00:00", "23:59", at(3))).toBe(false);
  });
  it("spans midnight", () => {
    expect(inQuietHours(true, "22:00", "08:00", at(23))).toBe(true);
    expect(inQuietHours(true, "22:00", "08:00", at(7, 59))).toBe(true);
    expect(inQuietHours(true, "22:00", "08:00", at(8))).toBe(false);
    expect(inQuietHours(true, "22:00", "08:00", at(12))).toBe(false);
  });
  it("works within a day", () => {
    expect(inQuietHours(true, "12:00", "13:30", at(13, 15))).toBe(true);
    expect(inQuietHours(true, "12:00", "13:30", at(13, 30))).toBe(false);
  });
});
