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
});
