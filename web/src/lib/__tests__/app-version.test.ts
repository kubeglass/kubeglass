// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { isRelease, readAppVersion } from "../app-version";

const page = (html: string) => new DOMParser().parseFromString(`<html><head>${html}</head></html>`, "text/html");

describe("app version", () => {
  it("is what the server that sent the page says, and dev where none did", () => {
    expect(readAppVersion(page('<meta name="kubeglass-base-path" content=""><meta name="kubeglass-version" content="v1.4.0">'))).toBe("v1.4.0");
    expect(readAppVersion(page(""))).toBe("dev");
    expect(readAppVersion(page('<meta name="kubeglass-version" content="">'))).toBe("dev");
    expect(readAppVersion(undefined)).toBe("dev");
  });

  it("tells a release from a build between tags", () => {
    for (const v of ["v1.4.0", "1.4.0", "v1.5.0-rc.1", "v2.0.0-beta.2"]) expect(isRelease(v)).toBe(true);
    for (const v of ["dev", "abc1234", "v1.4.0-3-gabc1234", "v1.4.0-dirty", "v1.4.0-3-gabc1234-dirty", "unknown"]) expect(isRelease(v)).toBe(false);
  });

  it("takes a pre-release's numbers with dots or without, and answers at once for a long run of digits", () => {
    for (const v of ["v1.5.0-rc", "v1.5.0-rc1", "v1.5.0-rc.1.2", "v1.5.0-rc1.2", "v1.5.0-alpha12"]) expect(isRelease(v)).toBe(true);
    for (const v of ["v1.5.0-rc..1", "v1.5.0-rc.", "v1.5.0-rc.1.", "v1.5.0-rc.x"]) expect(isRelease(v)).toBe(false);
    // Each digit could start a new number, so a regex that lets it tries
    // every split of the run before it fails.
    const start = performance.now();
    expect(isRelease(`0.0.0-rc${"0".repeat(28)}x`)).toBe(false);
    expect(performance.now() - start).toBeLessThan(50);
  });
});
