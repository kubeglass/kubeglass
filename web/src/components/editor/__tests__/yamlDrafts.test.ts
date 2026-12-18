// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { getDraft, setDraft, yamlDraftKey } from "../yamlDrafts";

describe("yamlDraftKey", () => {
  const web = { cluster: "colima", group: "cert-manager.io", resource: "certificates", namespace: "shop", name: "web" };

  it("keeps an object's edits apart from another cluster's object of the same names, and from another kind of its group", () => {
    setDraft(yamlDraftKey(web), { base: "a", text: "edited" });
    expect(getDraft(yamlDraftKey(web))?.text).toBe("edited");
    expect(getDraft(yamlDraftKey({ ...web, cluster: "lab-eu" }))).toBeUndefined();
    expect(getDraft(yamlDraftKey({ ...web, resource: "certificaterequests" }))).toBeUndefined();
    // A cluster's name can hold a slash (an EKS ARN), which can't make two keys one.
    expect(yamlDraftKey({ ...web, cluster: "a/b", group: "" })).not.toBe(yamlDraftKey({ ...web, cluster: "a", group: "b" }));
  });
});
