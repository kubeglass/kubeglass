// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { headerName, headerNames, listParamName } from "@/lib/header-names";

describe("header names", () => {
  it("sends a name in printable ASCII as it is, and others percent-encoded as RFC 8187 writes them", () => {
    expect(headerName("prod (eu)")).toBe("prod (eu)");
    expect(headerName("本番 (eu)")).toBe("UTF-8''%E6%9C%AC%E7%95%AA%20%28eu%29");
    // encodeURIComponent leaves these as they are; an ext-value doesn't.
    expect(headerName("é!'*")).toBe("UTF-8''%C3%A9%21%27%2A");
    expect(headerName(" prod")).toBe("UTF-8''%20prod");
  });

  it("encodes every name of a list when one needs it, a comma among them", () => {
    expect(headerNames(["devs", "ops"])).toBe("devs,ops");
    expect(headerNames(["dev,ops", "開発"])).toBe("UTF-8''dev%2Cops,%E9%96%8B%E7%99%BA");
  });

  it("leaves a URL's list value as it is unless it has a comma or starts like an encoded one", () => {
    expect(listParamName("開発 (x)")).toBe("開発 (x)");
    expect(listParamName("dev,ops")).toBe("UTF-8''dev%2Cops");
    expect(listParamName("utf-8''x")).toBe("UTF-8''utf-8%27%27x");
  });
});
