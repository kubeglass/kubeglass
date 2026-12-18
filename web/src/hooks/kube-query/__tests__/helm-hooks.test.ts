// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { goTimeToISO } from "../helm-hooks";

describe("goTimeToISO", () => {
  it("passes RFC 3339 through unchanged", () => {
    expect(goTimeToISO("2026-09-30T12:05:09Z")).toBe("2026-09-30T12:05:09Z");
    expect(goTimeToISO("2026-09-30T14:05:09+02:00")).toBe("2026-09-30T14:05:09+02:00");
  });

  it("converts Go's time.String() from older servers", () => {
    const iso = goTimeToISO("2026-09-30 14:05:09.123456789 +0200 CEST");
    expect(iso).toBe("2026-09-30T14:05:09.123+02:00");
    expect(new Date(iso).toISOString()).toBe("2026-09-30T12:05:09.123Z");
  });

  it("leaves an empty value empty", () => {
    expect(goTimeToISO("")).toBe("");
  });
});
