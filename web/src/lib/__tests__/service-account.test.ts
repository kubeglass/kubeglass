// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { parseServiceAccount } from "../service-account";

describe("parseServiceAccount", () => {
  it("takes a name in the namespace given, namespace/name, and the user name", () => {
    expect(parseServiceAccount("test-viewer", "kg-home")).toEqual({ namespace: "kg-home", name: "test-viewer" });
    // Who can writes a service account this way; it was looked up as kg-home/kg-home/test-viewer.
    expect(parseServiceAccount("kg-home/test-viewer", "default")).toEqual({ namespace: "kg-home", name: "test-viewer" });
    expect(parseServiceAccount(" system:serviceaccount:kg-home:test-viewer ", "default")).toEqual({ namespace: "kg-home", name: "test-viewer" });
  });

  it("says which part can't be a ServiceAccount", () => {
    expect(parseServiceAccount("a/b/c", "default")).toEqual({ error: "name", value: "b/c" });
    expect(parseServiceAccount("Web", "default")).toEqual({ error: "name", value: "Web" });
    expect(parseServiceAccount("web", "Not a namespace")).toEqual({ error: "namespace", value: "Not a namespace" });
    expect(parseServiceAccount("/web", "default")).toEqual({ error: "namespace", value: "" });
    expect(parseServiceAccount("system:serviceaccount:shop", "default")).toEqual({ error: "name", value: "system:serviceaccount:shop" });
  });
});
